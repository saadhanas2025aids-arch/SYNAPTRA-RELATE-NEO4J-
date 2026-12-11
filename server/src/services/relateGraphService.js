import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
let Database = null;
let RelateError = Error;
let ClosedError = Error;
let SyncRefusalError = Error;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_RELATE_DIR = path.resolve(__dirname, '../../data/synaptra-graph');

/**
 * Uniqueness constraints aligned strictly to SYNAPTRA's canonical MongoDB model IDs.
 * Every entity label uses its authoritative business identifier to prevent duplicates.
 */
export const RELATE_UNIQUENESS_CONSTRAINTS = [
  { name: 'dept_name_uniq', label: 'Department', property: 'name' },
  { name: 'prod_id_uniq', label: 'Product', property: 'productId' },
  { name: 'mat_id_uniq', label: 'Material', property: 'materialId' },
  { name: 'vend_id_uniq', label: 'Vendor', property: 'vendorId' },
  { name: 'exp_id_uniq', label: 'Exporter', property: 'exporterId' },
  { name: 'veh_id_uniq', label: 'Vehicle', property: 'vehicleId' },
  { name: 'ord_id_uniq', label: 'Order', property: 'orderId' },
  { name: 'rec_id_uniq', label: 'PurchaseRecommendation', property: 'recId' },
  { name: 'del_id_uniq', label: 'Delivery', property: 'deliveryId' },
  { name: 'task_id_uniq', label: 'WorkflowTask', property: 'taskId' },
  { name: 'pass_id_uniq', label: 'DecisionPassport', property: 'passportId' },
  { name: 'appr_id_uniq', label: 'Approval', property: 'approvalId' },
  { name: 'pay_id_uniq', label: 'Payment', property: 'paymentId' },
];

const state = {
  db: null,
  writeConn: null,
  readConn: null,
  dbPath: null,
  initPromise: null,
  initialized: false,
  constraintsCount: 0,
  lastBookmark: null,
  lastError: null,
  writeChain: Promise.resolve(),
};

export function cleanGraphProps(obj = {}) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (v instanceof Date) {
      out[k] = v.toISOString();
    } else if (typeof v === 'number' && !Number.isFinite(v)) {
      out[k] = null;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function clampLimit(rawLimit, fallback = 25, max = 100) {
  const n = Number(rawLimit);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(1, Math.floor(n)));
}

export function isRelateInitialized() {
  return Boolean(state.initialized && state.db && state.writeConn && state.readConn);
}

export function resolveRelateDbPath(customPath) {
  const fallbackDir = process.env.VERCEL ? '/tmp/synaptra-graph' : DEFAULT_RELATE_DIR;
  const raw = customPath ?? process.env.RELATE_DB_PATH ?? fallbackDir;
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed === ':memory:') {
    throw new Error(
      'Relate requires a persistent local directory path (RELATE_DB_PATH); ":memory:" is disallowed for persistent storage.'
    );
  }
  return path.resolve(trimmed);
}

/**
 * Single-writer async mutex: serializes all write transactions on `writeConn`
 * so concurrent Express requests never trigger overlapping WAL write conflicts
 * or SyncRefusalError on the writer connection.
 */
export function withWriteLock(task) {
  const next = state.writeChain.then(() => task());
  state.writeChain = next.catch(() => {});
  return next;
}

function resetInternalState() {
  state.db = null;
  state.writeConn = null;
  state.readConn = null;
  state.dbPath = null;
  state.initPromise = null;
  state.initialized = false;
  state.constraintsCount = 0;
}

function ensureOpen() {
  if (!state.initialized || !state.db || !state.writeConn || !state.readConn) {
    throw new Error('Relate graph database is not initialized. Call initRelateGraph() first.');
  }
}

function applyUniquenessConstraints(conn) {
  for (const { name, label, property } of RELATE_UNIQUENESS_CONSTRAINTS) {
    const ddl = `CREATE CONSTRAINT ${name} IF NOT EXISTS FOR (n:${label}) REQUIRE n.${property} IS UNIQUE`;
    conn.query(ddl);
  }
  const showRes = conn.query('SHOW CONSTRAINTS');
  return showRes.rows.length;
}

/**
 * Opens the persistent local directory-based Relate store, acquires dedicated
 * read/write connections, and ensures all uniqueness constraints exist.
 */
export async function initRelateGraph({ dbPath } = {}) {
  if (state.initialized && state.db) {
    return { dbPath: state.dbPath, constraintsCount: state.constraintsCount };
  }
  if (state.initPromise) {
    return state.initPromise;
  }

  state.initPromise = (async () => {
    const resolvedPath = resolveRelateDbPath(dbPath);
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

    let db = null;
    let writeConn = null;
    let readConn = null;

    try {
      if (!Database) {
        const mod = await import('@relate/relate');
        const relatePkg = mod.default || mod;
        ({ Database, RelateError, ClosedError, SyncRefusalError } = relatePkg);
      }
      db = Database.open(resolvedPath);
      writeConn = db.connect();
      readConn = db.connect();

      state.db = db;
      state.writeConn = writeConn;
      state.readConn = readConn;
      state.dbPath = resolvedPath;

      const constraintsCount = await withWriteLock(() => {
        const count = applyUniquenessConstraints(writeConn);
        db.checkpoint();
        return count;
      });

      state.constraintsCount = constraintsCount;
      state.initialized = true;
      state.lastError = null;

      return { dbPath: resolvedPath, constraintsCount };
    } catch (err) {
      state.lastError = err?.message || 'Failed to initialize Relate graph store';
      try {
        readConn?.close();
      } catch {}
      try {
        writeConn?.close();
      } catch {}
      try {
        db?.close();
      } catch {}
      resetInternalState();
      throw err;
    }
  })();

  return state.initPromise;
}

/**
 * Executes a parameterized Cypher read query asynchronously on the dedicated
 * read connection (safe alongside serialized writes on `writeConn`).
 */
export async function readQuery(cypher, params = {}) {
  ensureOpen();
  const result = await state.readConn.queryAsync(cypher, params);
  return {
    columns: result.columns,
    rows: result.rows,
    stats: result.stats,
    queryType: result.queryType,
    elapsedMs: result.consume().elapsedMs,
    graph: () => result.graph(),
  };
}

/**
 * Runs a single or multi-statement write function inside a serialized, explicit
 * Relate transaction (`begin` -> `commit` / `rollback`), retrying only when the
 * engine classifies the error as `retryable === true`.
 */
export async function runWriteTransaction(fn, { maxRetries = 2 } = {}) {
  ensureOpen();

  return withWriteLock(async () => {
    ensureOpen();
    let lastErr;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const conn = state.writeConn;
      conn.begin();
      try {
        const out = fn(conn);
        const bookmark = conn.commit();
        if (bookmark) state.lastBookmark = bookmark;
        state.lastError = null;
        return { result: out, bookmark };
      } catch (err) {
        lastErr = err;
        try {
          conn.rollback();
        } catch {}

        if (err instanceof RelateError && err.stage === 'internal') {
          state.lastError = err.message;
          await closeRelateGraph().catch(() => {});
          throw err;
        }

        const isRetryable = err instanceof RelateError && err.retryable === true;
        if (isRetryable && attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
          continue;
        }

        state.lastError = err?.message || 'Relate write failed';
        throw err;
      }
    }

    throw lastErr;
  });
}

/**
 * Executes a single parameterized Cypher write statement inside a serialized
 * transaction.
 */
export async function writeQuery(cypher, params = {}) {
  const { result, bookmark } = await runWriteTransaction((conn) => conn.query(cypher, params));
  return {
    columns: result.columns,
    rows: result.rows,
    stats: result.stats,
    queryType: result.queryType,
    bookmark: bookmark ?? result.bookmark,
    elapsedMs: result.consume().elapsedMs,
  };
}

export async function checkpointRelateGraph() {
  ensureOpen();
  return withWriteLock(() => {
    ensureOpen();
    state.db.checkpoint();
  });
}

/**
 * Gracefully drains pending writes, closes connections before the database
 * handle (prompt lease release per @relate/relate lifecycle contract), and
 * checkpoints the persistent directory store to disk.
 */
export async function closeRelateGraph() {
  await state.writeChain.catch(() => {});

  const { readConn, writeConn, db } = state;
  if (readConn) {
    try {
      await readConn.queryAsync('RETURN 1 AS ok').catch(() => {});
      readConn.close();
    } catch (err) {
      if (!(err instanceof ClosedError)) {
        try {
          readConn.close();
        } catch {}
      }
    }
  }
  if (writeConn) {
    try {
      writeConn.close();
    } catch {}
  }
  if (db) {
    try {
      db.close();
    } catch {}
  }

  resetInternalState();
}

export async function getRelateHealth() {
  if (!state.initialized || !state.db) {
    return {
      status: 'uninitialized',
      engine: '@relate/relate',
      storageType: 'directory',
      dbPath: state.dbPath || resolveRelateDbPath(),
      initialized: false,
      singleWriter: true,
      constraintsCount: 0,
      nodeCount: 0,
      relationshipCount: 0,
      lastBookmark: state.lastBookmark,
      lastError: state.lastError,
    };
  }

  try {
    const [constraintsRes, nodesRes, relsRes] = await Promise.all([
      readQuery('SHOW CONSTRAINTS'),
      readQuery('MATCH (n) RETURN count(n) AS count'),
      readQuery('MATCH ()-[r]->() RETURN count(r) AS count'),
    ]);

    return {
      status: 'ok',
      engine: '@relate/relate',
      storageType: 'directory',
      dbPath: state.dbPath,
      initialized: true,
      singleWriter: true,
      constraintsCount: constraintsRes.rows.length,
      constraints: constraintsRes.rows.map((c) => ({
        name: c.name,
        type: c.type,
        labels: c.labelsOrTypes,
        properties: c.properties,
      })),
      nodeCount: Number(nodesRes.rows[0]?.count ?? 0),
      relationshipCount: Number(relsRes.rows[0]?.count ?? 0),
      lastBookmark: state.lastBookmark,
      lastError: state.lastError,
    };
  } catch (err) {
    return {
      status: 'error',
      engine: '@relate/relate',
      storageType: 'directory',
      dbPath: state.dbPath,
      initialized: state.initialized,
      singleWriter: true,
      lastBookmark: state.lastBookmark,
      error: err?.message || 'Relate health check failed',
    };
  }
}

export async function getGraphOverview() {
  ensureOpen();
  const [health, labelsRes, relTypesRes] = await Promise.all([
    getRelateHealth(),
    readQuery('MATCH (n) UNWIND labels(n) AS label RETURN label, count(*) AS count ORDER BY count DESC LIMIT 50'),
    readQuery('MATCH ()-[r]->() RETURN type(r) AS type, count(*) AS count ORDER BY count DESC LIMIT 50'),
  ]);

  return {
    ...health,
    nodeCountsByLabel: labelsRes.rows.map((r) => ({ label: r.label, count: Number(r.count) })),
    relationshipCountsByType: relTypesRes.rows.map((r) => ({ type: r.type, count: Number(r.count) })),
  };
}

/**
 * Shared context query for Orchestrator & cross-agent inspection:
 * returns full connected context for a single order (bounded).
 */
export async function getOrderGraphContext(orderId) {
  ensureOpen();
  const orderRes = await readQuery(
    `MATCH (o:Order {orderId: $orderId})
     OPTIONAL MATCH (d:Department)-[:OWNS]->(o)
     OPTIONAL MATCH (e:Exporter)-[:HANDLES]->(o)
     OPTIONAL MATCH (o)-[req:REQUIRES]->(p:Product)
     RETURN o, d.name AS department, e, p, req.quantity AS requiredQty`,
    { orderId }
  );
  if (!orderRes.rows.length) return null;

  const base = orderRes.rows[0];
  const [materialsRes, excludedRes, recsRes, deliveriesRes, tasksRes, lineageRes] = await Promise.all([
    readQuery(
      `MATCH (o:Order {orderId: $orderId})-[:REQUIRES]->(p:Product)-[rm:REQUIRES_MATERIAL]->(m:Material)
       RETURN m.materialId AS materialId, m.name AS name, m.unit AS unit,
              m.onHand AS onHand, m.reserved AS reserved, m.available AS available,
              m.reorderPoint AS reorderPoint, rm.quantityPerUnit AS quantityPerUnit
       LIMIT 50`,
      { orderId }
    ),
    readQuery(
      `MATCH (o:Order {orderId: $orderId})-[:EXCLUDES_VENDOR]->(v:Vendor)
       RETURN v.vendorId AS vendorId, v.name AS name, v.reliability AS reliability
       LIMIT 25`,
      { orderId }
    ),
    readQuery(
      `MATCH (o:Order {orderId: $orderId})-[:HAS_RECOMMENDATION]->(r:PurchaseRecommendation)
       OPTIONAL MATCH (r)-[:FOR_MATERIAL]->(m:Material)
       OPTIONAL MATCH (r)-[sv:SELECTS_VENDOR]->(v:Vendor)
       RETURN r, m.materialId AS materialId, v.vendorId AS vendorId, v.name AS vendorName,
              sv.quantity AS quantity, sv.unitPrice AS unitPrice, sv.subtotal AS subtotal,
              sv.leadTimeDays AS leadTimeDays, sv.delayProbability AS delayProbability
       LIMIT 25`,
      { orderId }
    ),
    readQuery(
      `MATCH (o:Order {orderId: $orderId})-[:HAS_DELIVERY]->(del:Delivery)
       OPTIONAL MATCH (del)-[:USES_VEHICLE]->(veh:Vehicle)
       RETURN del, veh
       LIMIT 25`,
      { orderId }
    ),
    readQuery(
      `MATCH (o:Order {orderId: $orderId})-[:HAS_TASK]->(t:WorkflowTask)
       OPTIONAL MATCH (dept:Department)-[:OWNS]->(t)
       OPTIONAL MATCH (t)-[:DEPENDS_ON]->(dep:WorkflowTask)
       RETURN t, dept.name AS department, collect(DISTINCT dep.taskId) AS dependsOn
       LIMIT 50`,
      { orderId }
    ),
    getDecisionLineageContext(orderId),
  ]);

  return {
    order: base.o?.properties || null,
    department: base.department || 'Operations',
    exporter: base.e?.properties || null,
    product: base.p?.properties || null,
    materials: materialsRes.rows,
    excludedVendors: excludedRes.rows,
    recommendations: recsRes.rows.map((r) => ({
      ...(r.r?.properties || {}),
      materialId: r.materialId,
      vendorId: r.vendorId,
      vendorName: r.vendorName,
      quantity: r.quantity,
      unitPrice: r.unitPrice,
      subtotal: r.subtotal,
      leadTimeDays: r.leadTimeDays,
      delayProbability: r.delayProbability,
    })),
    deliveries: deliveriesRes.rows.map((d) => ({
      ...(d.del?.properties || {}),
      vehicle: d.veh?.properties || null,
    })),
    tasks: tasksRes.rows.map((t) => ({
      ...(t.t?.properties || {}),
      department: t.department,
      dependsOn: t.dependsOn || [],
    })),
    lineage: lineageRes,
  };
}

/**
 * Shared context query for Inventory Agent:
 * detects products, open orders, and competing demand sharing a material.
 */
export async function getMaterialDependencyContext(materialId, excludeOrderId = '', limit = 25) {
  ensureOpen();
  const safeLimit = clampLimit(limit, 25, 100);
  const [matRes, productsRes, ordersRes, suppliersRes] = await Promise.all([
    readQuery('MATCH (m:Material {materialId: $materialId}) RETURN m', { materialId }),
    readQuery(
      `MATCH (p:Product)-[rm:REQUIRES_MATERIAL]->(m:Material {materialId: $materialId})
       RETURN p.productId AS productId, p.name AS name, p.sku AS sku, rm.quantityPerUnit AS quantityPerUnit
       LIMIT $limit`,
      { materialId, limit: safeLimit }
    ),
    readQuery(
      `MATCH (o:Order)-[:REQUIRES]->(p:Product)-[rm:REQUIRES_MATERIAL]->(m:Material {materialId: $materialId})
       WHERE o.orderId <> $excludeOrderId
         AND o.status IN ['received', 'checked', 'sourcing', 'planned', 'awaiting_approval', 'delayed']
       RETURN o.orderId AS orderId, o.customer AS customer, o.status AS status, o.priority AS priority,
              o.quantity AS orderQty, rm.quantityPerUnit AS quantityPerUnit,
              toInteger(ceil(toFloat(o.quantity) * toFloat(rm.quantityPerUnit))) AS requiredMaterialQty
       LIMIT $limit`,
      { materialId, excludeOrderId, limit: safeLimit }
    ),
    readQuery(
      `MATCH (v:Vendor)-[q:PROVIDES_QUOTATION]->(m:Material {materialId: $materialId})
       OPTIONAL MATCH (v)-[s:SUPPLIES]->(m)
       RETURN v.vendorId AS vendorId, v.name AS vendorName, v.reliability AS reliability,
              v.injectedDelayDays AS injectedDelayDays, q.unitPrice AS unitPrice,
              q.leadTimeDays AS leadTimeDays, q.capacity AS capacity, q.moq AS moq,
              q.isMissingQuote AS isMissingQuote, s IS NOT NULL AS activelySupplies
       LIMIT $limit`,
      { materialId, limit: safeLimit }
    ),
  ]);

  if (!matRes.rows.length) return null;
  const material = matRes.rows[0].m.properties;
  const competingDemandQty = ordersRes.rows.reduce((sum, r) => sum + Number(r.requiredMaterialQty || 0), 0);

  return {
    material,
    dependentProducts: productsRes.rows,
    competingOrders: ordersRes.rows,
    competingDemandQty,
    availableAfterContention: Math.max(0, Number(material.available || 0) - competingDemandQty),
    suppliers: suppliersRes.rows,
  };
}

/**
 * Shared context query for Procurement Agent:
 * returns vendor materials, quotes, dependent orders, historical rejections, and payments.
 */
export async function getVendorDependencyContext(vendorId, limit = 25) {
  ensureOpen();
  const safeLimit = clampLimit(limit, 25, 100);
  const [vendorRes, suppliesRes, activeOrdersRes, rejectedRes, paymentsRes] = await Promise.all([
    readQuery('MATCH (v:Vendor {vendorId: $vendorId}) RETURN v', { vendorId }),
    readQuery(
      `MATCH (v:Vendor {vendorId: $vendorId})-[q:PROVIDES_QUOTATION]->(m:Material)
       OPTIONAL MATCH (v)-[s:SUPPLIES]->(m)
       RETURN m.materialId AS materialId, m.name AS materialName, m.available AS materialAvailable,
              q.quoteId AS quoteId, q.unitPrice AS unitPrice, q.leadTimeDays AS leadTimeDays,
              q.moq AS moq, q.capacity AS capacity, q.isMissingQuote AS isMissingQuote,
              s IS NOT NULL AS activelySupplies
       LIMIT $limit`,
      { vendorId, limit: safeLimit }
    ),
    readQuery(
      `MATCH (o:Order)-[:HAS_RECOMMENDATION]->(r:PurchaseRecommendation)-[sv:SELECTS_VENDOR]->(v:Vendor {vendorId: $vendorId})
       RETURN o.orderId AS orderId, o.customer AS customer, o.status AS orderStatus,
              r.recId AS recId, r.status AS recStatus, sv.quantity AS quantity, sv.subtotal AS subtotal
       LIMIT $limit`,
      { vendorId, limit: safeLimit }
    ),
    readQuery(
      `MATCH (o:Order)-[:EXCLUDES_VENDOR]->(v:Vendor {vendorId: $vendorId})
       OPTIONAL MATCH (o)-[:HAS_PASSPORT]->(:DecisionPassport)-[:HAS_APPROVAL]->(a:Approval {status: 'rejected'})-[:RECOMMENDS_VENDOR]->(v)
       RETURN o.orderId AS orderId, o.status AS orderStatus, a.approvalId AS rejectedApprovalId, a.comment AS rejectionComment
       LIMIT $limit`,
      { vendorId, limit: safeLimit }
    ),
    readQuery(
      `MATCH (v:Vendor {vendorId: $vendorId})-[:HAS_PAYMENT]->(p:Payment)
       RETURN p.paymentId AS paymentId, p.invoiceNo AS invoiceNo, p.amount AS amount,
              p.status AS status, p.anomalyReason AS anomalyReason
       LIMIT $limit`,
      { vendorId, limit: safeLimit }
    ),
  ]);

  if (!vendorRes.rows.length) return null;
  const flaggedOrOverdue = paymentsRes.rows.filter((p) => p.status === 'flagged' || p.status === 'overdue');

  return {
    vendor: vendorRes.rows[0].v.properties,
    materialsSupplied: suppliesRes.rows,
    activeOrderAllocations: activeOrdersRes.rows,
    exclusionAndRejectionHistory: rejectedRes.rows,
    payments: paymentsRes.rows,
    flaggedPaymentsCount: flaggedOrOverdue.length,
  };
}

/**
 * Shared context query for Transport Agent:
 * returns vehicle details, assigned deliveries, and potential capacity/schedule conflicts.
 */
export async function getVehicleCommitmentContext(vehicleId = null, limit = 25) {
  ensureOpen();
  const safeLimit = clampLimit(limit, 25, 100);
  const whereClause = vehicleId ? 'WHERE v.vehicleId = $vehicleId' : '';
  const res = await readQuery(
    `MATCH (v:Vehicle) ${whereClause}
     OPTIONAL MATCH (o:Order)-[:HAS_DELIVERY]->(d:Delivery)-[:USES_VEHICLE]->(v)
     WHERE d IS NULL OR d.status IN ['draft', 'scheduled', 'in_transit', 'delayed']
     OPTIONAL MATCH (e:Exporter)-[:HANDLES]->(o)
     RETURN v, collect(DISTINCT {
       deliveryId: d.deliveryId,
       status: d.status,
       scheduledDays: d.scheduledDays,
       estimatedCost: d.estimatedCost,
       missesDueDate: d.missesDueDate,
       orderId: o.orderId,
       orderStatus: o.status,
       deliveryLocation: o.deliveryLocation,
       exporter: e.companyName
     }) AS commitments
     LIMIT $limit`,
    { ...(vehicleId ? { vehicleId } : {}), limit: safeLimit }
  );

  const vehicles = res.rows.map((row) => {
    const cleanCommitments = (row.commitments || []).filter((c) => c.deliveryId !== null);
    const activeCount = cleanCommitments.filter((c) => ['scheduled', 'in_transit'].includes(c.status)).length;
    return {
      vehicle: row.v.properties,
      commitments: cleanCommitments,
      activeCommitmentCount: activeCount,
      hasActiveConflict: activeCount > 1,
    };
  });

  if (vehicleId) return vehicles[0] || null;
  return vehicles;
}

/**
 * Shared context query for Finance Agent:
 * aggregates department budgets, vendor exposure across recommendations, and payment anomalies.
 */
export async function getFinancialExposureContext(vendorIds = [], limit = 25) {
  ensureOpen();
  const safeLimit = clampLimit(limit, 25, 100);
  const hasVendorFilter = Array.isArray(vendorIds) && vendorIds.length > 0;

  const [deptRes, exposureRes, paymentsRes] = await Promise.all([
    readQuery('MATCH (d:Department) RETURN d ORDER BY d.name LIMIT 20'),
    readQuery(
      `MATCH (o:Order)-[:HAS_RECOMMENDATION]->(r:PurchaseRecommendation)-[sv:SELECTS_VENDOR]->(v:Vendor)
       WHERE r.status IN ['draft', 'awaiting_approval', 'approved']
       ${hasVendorFilter ? 'AND v.vendorId IN $vendorIds' : ''}
       RETURN v.vendorId AS vendorId, v.name AS vendorName,
              count(DISTINCT o) AS orderCount,
              sum(toFloat(sv.subtotal)) AS committedOrDraftSpend
       LIMIT $limit`,
      { ...(hasVendorFilter ? { vendorIds } : {}), limit: safeLimit }
    ),
    readQuery(
      `MATCH (v:Vendor)-[:HAS_PAYMENT]->(p:Payment)
       ${hasVendorFilter ? 'WHERE v.vendorId IN $vendorIds' : ''}
       RETURN v.vendorId AS vendorId, v.name AS vendorName,
              p.paymentId AS paymentId, p.invoiceNo AS invoiceNo, p.amount AS amount,
              p.status AS status, p.anomalyReason AS anomalyReason
       LIMIT $limit`,
      { ...(hasVendorFilter ? { vendorIds } : {}), limit: safeLimit }
    ),
  ]);

  return {
    departments: deptRes.rows.map((r) => r.d.properties),
    vendorSpendExposure: exposureRes.rows,
    vendorPayments: paymentsRes.rows,
  };
}

/**
 * Shared context query for Operations Agent:
 * retrieves workflow task chains, department ownership, and cross-order downstream impacts.
 */
export async function getWorkflowDependencyContext(orderId, limit = 50) {
  ensureOpen();
  const safeLimit = clampLimit(limit, 50, 100);
  const res = await readQuery(
    `MATCH (o:Order {orderId: $orderId})-[:HAS_TASK]->(t:WorkflowTask)
     OPTIONAL MATCH (d:Department)-[:OWNS]->(t)
     OPTIONAL MATCH (t)-[:DEPENDS_ON]->(up:WorkflowTask)
     OPTIONAL MATCH (down:WorkflowTask)-[:DEPENDS_ON]->(t)
     RETURN t, d.name AS department,
            collect(DISTINCT up.taskId) AS dependsOn,
            collect(DISTINCT down.taskId) AS blocksTasks
     ORDER BY t.taskId
     LIMIT $limit`,
    { orderId, limit: safeLimit }
  );

  const tasks = res.rows.map((r) => ({
    ...(r.t?.properties || {}),
    department: r.department || null,
    dependsOn: (r.dependsOn || []).filter(Boolean),
    blocksTasks: (r.blocksTasks || []).filter(Boolean),
  }));

  return {
    orderId,
    taskCount: tasks.length,
    delayedOrBlockedCount: tasks.filter((t) => t.status === 'delayed' || t.status === 'blocked').length,
    tasks,
  };
}

/**
 * Shared context query for Orchestrator:
 * retrieves DecisionPassport, Approvals, Recommendations, and Vendor selection/exclusion lineage.
 */
export async function getDecisionLineageContext(orderId, limit = 25) {
  ensureOpen();
  const safeLimit = clampLimit(limit, 25, 100);
  const [passportRes, approvalsRes, excludedRes, recsRes] = await Promise.all([
    readQuery(
      `MATCH (o:Order {orderId: $orderId})-[:HAS_PASSPORT]->(dp:DecisionPassport)
       OPTIONAL MATCH (dp)-[:SELECTS_VENDOR]->(v:Vendor)
       RETURN dp, v.vendorId AS selectedVendorId, v.name AS selectedVendorName
       LIMIT 5`,
      { orderId }
    ),
    readQuery(
      `MATCH (o:Order {orderId: $orderId})-[:HAS_PASSPORT]->(dp:DecisionPassport)-[:HAS_APPROVAL]->(a:Approval)
       OPTIONAL MATCH (a)-[:RECOMMENDS_VENDOR]->(rv:Vendor)
       OPTIONAL MATCH (a)-[:MODIFIES_TO_VENDOR]->(mv:Vendor)
       RETURN a, rv.name AS recommendedVendorName, mv.name AS modifiedVendorName
       LIMIT $limit`,
      { orderId, limit: safeLimit }
    ),
    readQuery(
      `MATCH (o:Order {orderId: $orderId})-[:EXCLUDES_VENDOR]->(v:Vendor)
       RETURN v.vendorId AS vendorId, v.name AS name, v.reliability AS reliability
       LIMIT $limit`,
      { orderId, limit: safeLimit }
    ),
    readQuery(
      `MATCH (o:Order {orderId: $orderId})-[:HAS_RECOMMENDATION]->(r:PurchaseRecommendation)
       OPTIONAL MATCH (r)-[sv:SELECTS_VENDOR]->(v:Vendor)
       RETURN r, v.vendorId AS vendorId, v.name AS vendorName, sv.subtotal AS subtotal, sv.leadTimeDays AS leadTimeDays
       LIMIT $limit`,
      { orderId, limit: safeLimit }
    ),
  ]);

  const dpRow = passportRes.rows[0];
  return {
    orderId,
    passport: dpRow
      ? {
          ...(dpRow.dp?.properties || {}),
          selectedVendorId: dpRow.selectedVendorId || null,
          selectedVendorName: dpRow.selectedVendorName || null,
        }
      : null,
    approvals: approvalsRes.rows.map((r) => ({
      ...(r.a?.properties || {}),
      recommendedVendorName: r.recommendedVendorName || null,
      modifiedVendorName: r.modifiedVendorName || null,
    })),
    excludedVendors: excludedRes.rows,
    recommendations: recsRes.rows.map((r) => ({
      ...(r.r?.properties || {}),
      vendorId: r.vendorId || null,
      vendorName: r.vendorName || null,
      subtotal: r.subtotal ?? null,
      leadTimeDays: r.leadTimeDays ?? null,
    })),
  };
}

function getNodeDisplayInfo(node) {
  const label = node.labels?.[0] || 'Entity';
  const props = node.properties || {};
  switch (label) {
    case 'Order':
      return { entityId: props.orderId, label: `${props.orderId} (${props.customer || 'Order'})`, type: 'order' };
    case 'Vendor':
      return { entityId: props.vendorId, label: props.name || props.vendorId, type: 'supplier' };
    case 'Material':
      return { entityId: props.materialId, label: props.name || props.materialId, type: 'material' };
    case 'Product':
      return { entityId: props.productId, label: props.name || props.productId, type: 'product' };
    case 'Department':
      return { entityId: props.name, label: props.name, type: 'department' };
    case 'Vehicle':
      return { entityId: props.vehicleId, label: props.name || props.vehicleId, type: 'vehicle' };
    case 'WorkflowTask':
      return { entityId: props.taskId, label: props.step || props.taskId, type: 'task' };
    case 'Exporter':
      return { entityId: props.exporterId, label: props.companyName || props.exporterId, type: 'exporter' };
    case 'PurchaseRecommendation':
      return { entityId: props.recId, label: props.recId, type: 'recommendation' };
    case 'Delivery':
      return { entityId: props.deliveryId, label: props.deliveryId, type: 'delivery' };
    case 'DecisionPassport':
      return { entityId: props.passportId, label: props.passportId, type: 'passport' };
    case 'Approval':
      return { entityId: props.approvalId, label: props.approvalId, type: 'approval' };
    case 'Payment':
      return { entityId: props.paymentId, label: `${props.paymentId} (${props.invoiceNo || ''})`.trim(), type: 'payment' };
    default:
      return { entityId: node.elementId, label: node.elementId, type: label.toLowerCase() };
  }
}

/**
 * Persistent multi-hop ripple impact analysis backed by Relate Cypher traversal.
 * Uses bounded depth (1..3) and deterministic severity scoring derived strictly from
 * real hop distance, order due-date slack / status, and delayDays.
 */
export async function getRippleImpactFromGraph({ triggerType = 'order', triggerId, delayDays = 0, limit = 40 } = {}) {
  ensureOpen();
  const safeLimit = clampLimit(limit, 40, 100);
  const originSpecs = {
    order: { label: 'Order', prop: 'orderId', prefix: 'ORD:' },
    vendor: { label: 'Vendor', prop: 'vendorId', prefix: 'VND:' },
    material: { label: 'Material', prop: 'materialId', prefix: 'MAT:' },
    vehicle: { label: 'Vehicle', prop: 'vehicleId', prefix: 'VEH:' },
    task: { label: 'WorkflowTask', prop: 'taskId', prefix: 'TSK:' },
  };
  const spec = originSpecs[triggerType] || originSpecs.order;

  const originRes = await readQuery(
    `MATCH (origin:${spec.label} {${spec.prop}: $triggerId}) RETURN origin`,
    { triggerId: String(triggerId || '') }
  );
  if (!originRes.rows.length) {
    return {
      source: 'relate-graph',
      origin: `${spec.prefix}${triggerId}`,
      graphSize: 0,
      nodes: [],
      edges: [],
      impacts: [],
    };
  }

  const originNode = originRes.rows[0].origin;
  const maxDepth = triggerType === 'order' ? 2 : 3;

  const [countRes, pathsRes] = await Promise.all([
    readQuery('MATCH (n) RETURN count(n) AS total'),
    readQuery(
      `MATCH p = (origin:${spec.label} {${spec.prop}: $triggerId})-[*1..${maxDepth}]-(target)
       RETURN p, elementId(target) AS targetElementId, length(p) AS hop
       ORDER BY hop ASC
       LIMIT $limit`,
      { triggerId: String(triggerId || ''), limit: safeLimit }
    ),
  ]);

  const hopByElementId = new Map([[originNode.elementId, 0]]);
  for (const row of pathsRes.rows) {
    const eid = row.targetElementId;
    const hop = Number(row.hop || 1);
    if (!hopByElementId.has(eid) || hop < hopByElementId.get(eid)) {
      hopByElementId.set(eid, hop);
    }
  }

  const extracted = pathsRes.graph();
  const nodeMap = new Map();
  const allNodes = [originNode, ...extracted.nodes];
  for (const n of allNodes) {
    if (nodeMap.has(n.elementId)) continue;
    const info = getNodeDisplayInfo(n);
    const hop = hopByElementId.get(n.elementId) ?? 1;
    nodeMap.set(n.elementId, {
      id: `${n.labels?.[0] || 'Entity'}:${info.entityId}`,
      elementId: n.elementId,
      entityId: info.entityId,
      label: info.label,
      type: info.type,
      neo4jLabel: n.labels?.[0] || 'Entity',
      hop,
      isOrigin: n.elementId === originNode.elementId,
      properties: n.properties,
    });
  }

  const edgesOut = [];
  const seenEdgeIds = new Set();
  for (const r of extracted.relationships) {
    if (seenEdgeIds.has(r.elementId)) continue;
    const srcNode = nodeMap.get(r.startElementId);
    const dstNode = nodeMap.get(r.endElementId);
    if (!srcNode || !dstNode) continue;
    seenEdgeIds.add(r.elementId);
    edgesOut.push({
      id: r.elementId,
      source: srcNode.id,
      target: dstNode.id,
      relation: r.type,
      properties: r.properties,
    });
  }

  const nowMs = Date.now();
  const numDelay = Number(delayDays || 0);
  const impacts = [];
  for (const n of nodeMap.values()) {
    if (n.isOrigin) continue;
    let slack = 3 - numDelay;
    if (n.neo4jLabel === 'Order' && n.properties?.dueDate) {
      slack = Math.max(-5, Math.round((new Date(n.properties.dueDate).getTime() - nowMs) / 86400000));
    }
    const entityDelay = Number(n.properties?.injectedDelayDays ?? n.properties?.delayDays ?? 0);
    const statusBoost = ['delayed', 'blocked', 'flagged', 'overdue'].includes(n.properties?.status) ? 12 : 0;
    const severity = Number(
      Math.min(
        100,
        100 / (n.hop + 0.5) + Math.max(0, (6 - slack) * 5) + (numDelay + entityDelay) * 4 + statusBoost
      ).toFixed(1)
    );
    impacts.push({
      nodeId: n.id,
      entityId: n.entityId,
      label: n.label,
      type: n.type,
      hopDistance: n.hop,
      severityScore: severity,
      severityBand: severity >= 75 ? 'CRITICAL' : severity >= 50 ? 'HIGH' : 'WATCH',
      status: n.properties?.status || null,
    });
  }
  impacts.sort((a, b) => b.severityScore - a.severityScore);

  const originMapped = nodeMap.get(originNode.elementId);
  return {
    source: 'relate-graph',
    origin: originMapped?.id || `${spec.prefix}${triggerId}`,
    graphSize: Number(countRes.rows[0]?.total ?? nodeMap.size),
    nodes: [...nodeMap.values()],
    edges: edgesOut,
    impacts: impacts.slice(0, 20),
  };
}

export { RelateError, ClosedError, SyncRefusalError };
