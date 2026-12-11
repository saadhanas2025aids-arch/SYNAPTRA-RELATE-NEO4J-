import {
  AgentLog,
  Approval,
  BOM,
  Budget,
  DecisionPassport,
  Delivery,
  Exporter,
  GraphSyncOutbox,
  Inventory,
  Material,
  Order,
  Payment,
  Product,
  PurchaseRecommendation,
  Quotation,
  Vehicle,
  Vendor,
  WorkflowTask,
} from '../models/index.js';
import {
  checkpointRelateGraph,
  cleanGraphProps,
  isRelateInitialized,
  runWriteTransaction,
} from './relateGraphService.js';

const DEPARTMENTS = ['Inventory', 'Procurement', 'Transport', 'Finance', 'Operations'];

const ENTITY_DELETE_SPECS = {
  order: { label: 'Order', key: 'orderId' },
  vendor: { label: 'Vendor', key: 'vendorId' },
  material: { label: 'Material', key: 'materialId' },
  product: { label: 'Product', key: 'productId' },
  exporter: { label: 'Exporter', key: 'exporterId' },
  vehicle: { label: 'Vehicle', key: 'vehicleId' },
  payment: { label: 'Payment', key: 'paymentId' },
  task: { label: 'WorkflowTask', key: 'taskId' },
  budget: { label: 'Department', key: 'name' },
};

function mapMaterialProps(m, inv = {}) {
  const onHand = Number(inv.onHand ?? 0);
  const reserved = Number(inv.reserved ?? 0);
  return cleanGraphProps({
    materialId: m.materialId,
    name: m.name,
    unit: m.unit,
    safetyStock: Number(m.safetyStock ?? 0),
    reorderPoint: Number(m.reorderPoint ?? 0),
    standardCost: Number(m.standardCost ?? 0),
    category: m.category || 'Component',
    onHand,
    reserved,
    available: Math.max(0, onHand - reserved),
    location: inv.location || 'WH-A1',
  });
}

function mapVendorProps(v) {
  return cleanGraphProps({
    vendorId: v.vendorId,
    name: v.name,
    reliability: Number(v.reliability ?? 0.85),
    quality: Number(v.quality ?? 0.85),
    location: v.location,
    distanceKm: Number(v.distanceKm ?? 0),
    isPreferred: Boolean(v.isPreferred),
    injectedDelayDays: Number(v.injectedDelayDays ?? 0),
  });
}

function mapOrderProps(o) {
  return cleanGraphProps({
    orderId: o.orderId,
    customer: o.customer,
    exporterId: o.exporterId || '',
    transporterName: o.transporterName || '',
    productId: o.productId,
    quantity: Number(o.quantity ?? 0),
    dueDate: o.dueDate ? new Date(o.dueDate).toISOString() : null,
    deliveryLocation: o.deliveryLocation || 'Bengaluru',
    status: o.status,
    riskScore: Number(o.riskScore ?? 0),
    priority: o.priority || 'standard',
    blockingConstraint: o.blockingConstraint || '',
  });
}

function resolveExporterForOrder(order, exporters) {
  if (order.exporterId) {
    const byId = exporters.find((e) => e.exporterId === order.exporterId);
    if (byId) return byId;
  }
  const cust = String(order.customer || '').trim().toLowerCase();
  if (!cust) return null;
  return exporters.find((e) => String(e.companyName || '').trim().toLowerCase() === cust) || null;
}

/**
 * Full repeatable reconciliation from MongoDB (authoritative source of truth)
 * into Relate inside one atomic transaction.
 */
export async function rebuildGraphFromMongo() {
  if (!isRelateInitialized()) {
    throw new Error('Relate graph store is not initialized.');
  }

  const [
    budgets,
    products,
    materials,
    inventories,
    boms,
    vendors,
    quotations,
    exporters,
    vehicles,
    orders,
    recs,
    deliveries,
    tasks,
    passports,
    approvals,
    payments,
  ] = await Promise.all([
    Budget.find({}).lean(),
    Product.find({}).lean(),
    Material.find({}).lean(),
    Inventory.find({}).lean(),
    BOM.find({}).lean(),
    Vendor.find({}).lean(),
    Quotation.find({}).lean(),
    Exporter.find({}).lean(),
    Vehicle.find({}).lean(),
    Order.find({}).lean(),
    PurchaseRecommendation.find({}).lean(),
    Delivery.find({}).lean(),
    WorkflowTask.find({}).lean(),
    DecisionPassport.find({}).lean(),
    Approval.find({}).lean(),
    Payment.find({}).lean(),
  ]);

  const budgetMap = Object.fromEntries(budgets.map((b) => [b.department, b]));
  const invMap = Object.fromEntries(inventories.map((i) => [i.materialId, i]));

  const deptRows = DEPARTMENTS.map((name) => {
    const b = budgetMap[name] || {};
    return {
      name,
      props: cleanGraphProps({
        name,
        allocated: Number(b.allocated ?? 0),
        spent: Number(b.spent ?? 0),
        committed: Number(b.committed ?? 0),
      }),
    };
  });

  const prodRows = products.map((p) => ({
    productId: p.productId,
    props: cleanGraphProps({
      productId: p.productId,
      name: p.name,
      sku: p.sku,
      unit: p.unit || 'units',
      unitCost: Number(p.unitCost ?? 0),
      sellingPrice: Number(p.sellingPrice ?? 0),
      category: p.category || 'Furniture',
    }),
  }));

  const matRows = materials.map((m) => ({
    materialId: m.materialId,
    props: mapMaterialProps(m, invMap[m.materialId]),
  }));

  const vendRows = vendors.map((v) => ({
    vendorId: v.vendorId,
    props: mapVendorProps(v),
  }));

  const expRows = exporters.map((e) => ({
    exporterId: e.exporterId,
    props: cleanGraphProps({
      exporterId: e.exporterId,
      companyName: e.companyName,
      contactPerson: e.contactPerson || '',
      city: e.city,
      country: e.country || 'India',
    }),
  }));

  const vehRows = vehicles.map((v) => ({
    vehicleId: v.vehicleId,
    props: cleanGraphProps({
      vehicleId: v.vehicleId,
      name: v.name,
      transporterName: v.transporterName || 'In-House Fleet',
      plateNumber: v.plateNumber || '',
      type: v.type,
      capacityUnits: Number(v.capacityUnits ?? 0),
      costPerKm: Number(v.costPerKm ?? 0),
      available: Boolean(v.available),
      baseLocation: v.baseLocation || 'Chennai Hub',
    }),
  }));

  const orderRows = orders.map((o) => ({
    orderId: o.orderId,
    props: mapOrderProps(o),
  }));

  const recRows = recs.map((r) => ({
    recId: r.recId,
    props: cleanGraphProps({
      recId: r.recId,
      orderId: r.orderId,
      materialId: r.materialId,
      totalQuantity: Number(r.totalQuantity ?? 0),
      totalValue: Number(r.totalValue ?? 0),
      status: r.status,
    }),
  }));

  const delRows = deliveries.map((d) => ({
    deliveryId: d.deliveryId,
    props: cleanGraphProps({
      deliveryId: d.deliveryId,
      orderId: d.orderId,
      recId: d.recId || '',
      vehicleId: d.vehicleId,
      vendorId: d.vendorId,
      scheduledDays: Number(d.scheduledDays ?? 0),
      estimatedCost: Number(d.estimatedCost ?? 0),
      missesDueDate: Boolean(d.missesDueDate),
      status: d.status,
    }),
  }));

  const taskRows = tasks.map((t) => ({
    taskId: t.taskId,
    props: cleanGraphProps({
      taskId: t.taskId,
      orderId: t.orderId,
      step: t.step,
      department: t.department,
      ownerAgent: t.ownerAgent,
      status: t.status,
      dueDate: t.dueDate ? new Date(t.dueDate).toISOString() : null,
      delayDays: Number(t.delayDays ?? 0),
    }),
  }));

  const passRows = passports.map((p) => ({
    passportId: p.passportId,
    props: cleanGraphProps({
      passportId: p.passportId,
      orderId: p.orderId,
      riskTier: p.riskTier,
      autonomyAction: p.autonomyAction,
      selectedVendorId: p.selectedVendorId || '',
      selectedSummary: p.selectedSummary || '',
      totalValue: Number(p.totalValue ?? 0),
      status: p.status,
    }),
  }));

  const apprRows = approvals.map((a) => ({
    approvalId: a.approvalId,
    props: cleanGraphProps({
      approvalId: a.approvalId,
      passportId: a.passportId,
      orderId: a.orderId,
      recId: a.recId || '',
      title: a.title,
      riskTier: a.riskTier,
      recommendedVendorId: a.recommendedVendorId || '',
      modifiedVendorId: a.modifiedVendorId || '',
      estimatedCost: Number(a.estimatedCost ?? 0),
      status: a.status,
      decidedBy: a.decidedBy || '',
      decidedRole: a.decidedRole || '',
      comment: a.comment || '',
    }),
  }));

  const payRows = payments.map((p) => ({
    paymentId: p.paymentId,
    props: cleanGraphProps({
      paymentId: p.paymentId,
      vendorId: p.vendorId,
      invoiceNo: p.invoiceNo,
      amount: Number(p.amount ?? 0),
      dueDate: p.dueDate ? new Date(p.dueDate).toISOString() : null,
      status: p.status,
      department: p.department || 'Procurement',
      anomalyReason: p.anomalyReason || '',
    }),
  }));

  const bomRows = boms.map((b) => ({
    productId: b.productId,
    materialId: b.materialId,
    quantityPerUnit: Number(b.quantityPerUnit ?? 1),
  }));

  const quoteRows = quotations.map((q) => ({
    quoteId: q.quoteId,
    vendorId: q.vendorId,
    materialId: q.materialId,
    props: cleanGraphProps({
      quoteId: q.quoteId,
      unitPrice: Number(q.unitPrice ?? 0),
      moq: Number(q.moq ?? 1),
      leadTimeDays: Number(q.leadTimeDays ?? 1),
      capacity: Number(q.capacity ?? 1),
      isMissingQuote: Boolean(q.isMissingQuote),
    }),
  }));
  const supplyRows = quoteRows.filter((q) => !q.props.isMissingQuote);

  const orderRequireRows = orders.map((o) => ({
    orderId: o.orderId,
    productId: o.productId,
    quantity: Number(o.quantity ?? 0),
  }));

  const exporterHandlesRows = orders
    .map((o) => {
      const exp = resolveExporterForOrder(o, exporters);
      return exp ? { exporterId: exp.exporterId, orderId: o.orderId } : null;
    })
    .filter(Boolean);

  const excludedRows = [];
  for (const o of orders) {
    for (const vid of o.excludedVendorIds || []) {
      excludedRows.push({ orderId: o.orderId, vendorId: vid });
    }
  }

  const recSelectVendorRows = [];
  for (const r of recs) {
    for (const a of r.allocations || []) {
      if (!a.vendorId) continue;
      recSelectVendorRows.push({
        recId: r.recId,
        vendorId: a.vendorId,
        props: cleanGraphProps({
          quantity: Number(a.quantity ?? 0),
          unitPrice: Number(a.unitPrice ?? 0),
          subtotal: Number(a.subtotal ?? 0),
          leadTimeDays: Number(a.leadTimeDays ?? 0),
          score: Number(a.score ?? 0),
          delayProbability: Number(a.delayProbability ?? 0),
        }),
      });
    }
  }

  const taskDepRows = [];
  for (const t of tasks) {
    for (const depId of t.dependsOn || []) {
      taskDepRows.push({ taskId: t.taskId, depTaskId: depId });
    }
  }

  await runWriteTransaction((conn) => {
    conn.query('MATCH (n) DETACH DELETE n');

    if (deptRows.length) {
      conn.query('UNWIND $rows AS row MERGE (d:Department {name: row.name}) SET d += row.props', { rows: deptRows });
    }
    if (prodRows.length) {
      conn.query('UNWIND $rows AS row MERGE (p:Product {productId: row.productId}) SET p += row.props', { rows: prodRows });
    }
    if (matRows.length) {
      conn.query('UNWIND $rows AS row MERGE (m:Material {materialId: row.materialId}) SET m += row.props', { rows: matRows });
    }
    if (vendRows.length) {
      conn.query('UNWIND $rows AS row MERGE (v:Vendor {vendorId: row.vendorId}) SET v += row.props', { rows: vendRows });
    }
    if (expRows.length) {
      conn.query('UNWIND $rows AS row MERGE (e:Exporter {exporterId: row.exporterId}) SET e += row.props', { rows: expRows });
    }
    if (vehRows.length) {
      conn.query('UNWIND $rows AS row MERGE (v:Vehicle {vehicleId: row.vehicleId}) SET v += row.props', { rows: vehRows });
    }
    if (orderRows.length) {
      conn.query('UNWIND $rows AS row MERGE (o:Order {orderId: row.orderId}) SET o += row.props', { rows: orderRows });
    }
    if (recRows.length) {
      conn.query('UNWIND $rows AS row MERGE (r:PurchaseRecommendation {recId: row.recId}) SET r += row.props', { rows: recRows });
    }
    if (delRows.length) {
      conn.query('UNWIND $rows AS row MERGE (d:Delivery {deliveryId: row.deliveryId}) SET d += row.props', { rows: delRows });
    }
    if (taskRows.length) {
      conn.query('UNWIND $rows AS row MERGE (t:WorkflowTask {taskId: row.taskId}) SET t += row.props', { rows: taskRows });
    }
    if (passRows.length) {
      conn.query('UNWIND $rows AS row MERGE (p:DecisionPassport {passportId: row.passportId}) SET p += row.props', { rows: passRows });
    }
    if (apprRows.length) {
      conn.query('UNWIND $rows AS row MERGE (a:Approval {approvalId: row.approvalId}) SET a += row.props', { rows: apprRows });
    }
    if (payRows.length) {
      conn.query('UNWIND $rows AS row MERGE (p:Payment {paymentId: row.paymentId}) SET p += row.props', { rows: payRows });
    }

    // Verified Domain Relationships
    if (bomRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (p:Product {productId: row.productId}), (m:Material {materialId: row.materialId})
         MERGE (p)-[r:REQUIRES_MATERIAL]->(m)
         SET r.quantityPerUnit = row.quantityPerUnit`,
        { rows: bomRows }
      );
    }
    if (quoteRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (v:Vendor {vendorId: row.vendorId}), (m:Material {materialId: row.materialId})
         MERGE (v)-[r:PROVIDES_QUOTATION {quoteId: row.quoteId}]->(m)
         SET r += row.props`,
        { rows: quoteRows }
      );
    }
    if (supplyRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (v:Vendor {vendorId: row.vendorId}), (m:Material {materialId: row.materialId})
         MERGE (v)-[r:SUPPLIES]->(m)
         SET r += row.props`,
        { rows: supplyRows }
      );
    }
    if (orderRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (d:Department {name: 'Operations'}), (o:Order {orderId: row.orderId})
         MERGE (d)-[:OWNS]->(o)`,
        { rows: orderRows }
      );
    }
    if (orderRequireRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (o:Order {orderId: row.orderId}), (p:Product {productId: row.productId})
         MERGE (o)-[r:REQUIRES]->(p)
         SET r.quantity = row.quantity`,
        { rows: orderRequireRows }
      );
    }
    if (exporterHandlesRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (e:Exporter {exporterId: row.exporterId}), (o:Order {orderId: row.orderId})
         MERGE (e)-[:HANDLES]->(o)`,
        { rows: exporterHandlesRows }
      );
    }
    if (excludedRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (o:Order {orderId: row.orderId}), (v:Vendor {vendorId: row.vendorId})
         MERGE (o)-[:EXCLUDES_VENDOR]->(v)`,
        { rows: excludedRows }
      );
    }
    if (recRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (o:Order {orderId: row.props.orderId}), (r:PurchaseRecommendation {recId: row.recId})
         MERGE (o)-[:HAS_RECOMMENDATION]->(r)`,
        { rows: recRows }
      );
      conn.query(
        `UNWIND $rows AS row
         MATCH (r:PurchaseRecommendation {recId: row.recId}), (m:Material {materialId: row.props.materialId})
         MERGE (r)-[:FOR_MATERIAL]->(m)`,
        { rows: recRows }
      );
    }
    if (recSelectVendorRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (r:PurchaseRecommendation {recId: row.recId}), (v:Vendor {vendorId: row.vendorId})
         MERGE (r)-[rel:SELECTS_VENDOR]->(v)
         SET rel += row.props`,
        { rows: recSelectVendorRows }
      );
    }
    if (delRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (o:Order {orderId: row.props.orderId}), (d:Delivery {deliveryId: row.deliveryId})
         MERGE (o)-[:HAS_DELIVERY]->(d)`,
        { rows: delRows }
      );
      conn.query(
        `UNWIND $rows AS row
         MATCH (d:Delivery {deliveryId: row.deliveryId}), (v:Vehicle {vehicleId: row.props.vehicleId})
         MERGE (d)-[:USES_VEHICLE]->(v)`,
        { rows: delRows }
      );
      conn.query(
        `UNWIND $rows AS row
         MATCH (d:Delivery {deliveryId: row.deliveryId}), (vn:Vendor {vendorId: row.props.vendorId})
         MERGE (d)-[:FROM_VENDOR]->(vn)`,
        { rows: delRows }
      );
    }
    if (taskRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (o:Order {orderId: row.props.orderId}), (t:WorkflowTask {taskId: row.taskId})
         MERGE (o)-[:HAS_TASK]->(t)`,
        { rows: taskRows }
      );
      conn.query(
        `UNWIND $rows AS row
         MATCH (d:Department {name: row.props.department}), (t:WorkflowTask {taskId: row.taskId})
         MERGE (d)-[:OWNS]->(t)`,
        { rows: taskRows }
      );
    }
    if (taskDepRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (t:WorkflowTask {taskId: row.taskId}), (dep:WorkflowTask {taskId: row.depTaskId})
         MERGE (t)-[:DEPENDS_ON]->(dep)`,
        { rows: taskDepRows }
      );
    }
    if (passRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (o:Order {orderId: row.props.orderId}), (p:DecisionPassport {passportId: row.passportId})
         MERGE (o)-[:HAS_PASSPORT]->(p)`,
        { rows: passRows }
      );
      const passWithVendor = passRows.filter((p) => p.props.selectedVendorId);
      if (passWithVendor.length) {
        conn.query(
          `UNWIND $rows AS row
           MATCH (p:DecisionPassport {passportId: row.passportId}), (v:Vendor {vendorId: row.props.selectedVendorId})
           MERGE (p)-[:SELECTS_VENDOR]->(v)`,
          { rows: passWithVendor }
        );
      }
    }
    if (apprRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (p:DecisionPassport {passportId: row.props.passportId}), (a:Approval {approvalId: row.approvalId})
         MERGE (p)-[:HAS_APPROVAL]->(a)`,
        { rows: apprRows }
      );
      const apprRecVend = apprRows.filter((a) => a.props.recommendedVendorId);
      if (apprRecVend.length) {
        conn.query(
          `UNWIND $rows AS row
           MATCH (a:Approval {approvalId: row.approvalId}), (v:Vendor {vendorId: row.props.recommendedVendorId})
           MERGE (a)-[:RECOMMENDS_VENDOR]->(v)`,
          { rows: apprRecVend }
        );
      }
      const apprModVend = apprRows.filter((a) => a.props.modifiedVendorId);
      if (apprModVend.length) {
        conn.query(
          `UNWIND $rows AS row
           MATCH (a:Approval {approvalId: row.approvalId}), (v:Vendor {vendorId: row.props.modifiedVendorId})
           MERGE (a)-[:MODIFIES_TO_VENDOR]->(v)`,
          { rows: apprModVend }
        );
      }
    }
    if (payRows.length) {
      conn.query(
        `UNWIND $rows AS row
         MATCH (v:Vendor {vendorId: row.props.vendorId}), (p:Payment {paymentId: row.paymentId})
         MERGE (v)-[:HAS_PAYMENT]->(p)`,
        { rows: payRows }
      );
      conn.query(
        `UNWIND $rows AS row
         MATCH (d:Department {name: row.props.department}), (p:Payment {paymentId: row.paymentId})
         MERGE (d)-[:MANAGES_PAYMENT]->(p)`,
        { rows: payRows }
      );
    }
  });

  await checkpointRelateGraph();
  await GraphSyncOutbox.updateMany(
    { status: { $in: ['pending', 'failed', 'processing'] } },
    { status: 'done', lastError: '' }
  );

  return {
    departments: deptRows.length,
    products: prodRows.length,
    materials: matRows.length,
    vendors: vendRows.length,
    exporters: expRows.length,
    vehicles: vehRows.length,
    orders: orderRows.length,
    recommendations: recRows.length,
    deliveries: delRows.length,
    tasks: taskRows.length,
    passports: passRows.length,
    approvals: apprRows.length,
    payments: payRows.length,
  };
}

async function syncOrderSubgraph(orderId) {
  const [order, recs, deliveries, tasks, passport, approvals, exporters, budgets] = await Promise.all([
    Order.findOne({ orderId }).lean(),
    PurchaseRecommendation.find({ orderId }).lean(),
    Delivery.find({ orderId }).lean(),
    WorkflowTask.find({ orderId }).lean(),
    DecisionPassport.findOne({ orderId }).lean(),
    Approval.find({ orderId }).lean(),
    Exporter.find({}).lean(),
    Budget.find({}).lean(),
  ]);

  if (!order) {
    await runWriteTransaction((conn) => {
      conn.query('MATCH (o:Order {orderId: $orderId}) OPTIONAL MATCH (o)-[:HAS_RECOMMENDATION]->(r) DETACH DELETE r', { orderId });
      conn.query('MATCH (o:Order {orderId: $orderId}) OPTIONAL MATCH (o)-[:HAS_DELIVERY]->(d) DETACH DELETE d', { orderId });
      conn.query('MATCH (o:Order {orderId: $orderId}) OPTIONAL MATCH (o)-[:HAS_TASK]->(t) DETACH DELETE t', { orderId });
      conn.query('MATCH (o:Order {orderId: $orderId}) OPTIONAL MATCH (o)-[:HAS_PASSPORT]->(p)-[:HAS_APPROVAL]->(a) DETACH DELETE a', { orderId });
      conn.query('MATCH (o:Order {orderId: $orderId}) OPTIONAL MATCH (o)-[:HAS_PASSPORT]->(p) DETACH DELETE p', { orderId });
      conn.query('MATCH (o:Order {orderId: $orderId}) DETACH DELETE o', { orderId });
    });
    return;
  }

  const exp = resolveExporterForOrder(order, exporters);
  const procBudget = budgets.find((b) => b.department === 'Procurement');

  await runWriteTransaction((conn) => {
    conn.query('MERGE (d:Department {name: $name})', { name: 'Operations' });
    conn.query('MERGE (o:Order {orderId: $orderId}) SET o += $props', {
      orderId,
      props: mapOrderProps(order),
    });

    // Department OWNS Order & Order REQUIRES Product
    conn.query('MATCH (:Department)-[r:OWNS]->(o:Order {orderId: $orderId}) DELETE r', { orderId });
    conn.query('MATCH (d:Department {name: $dept}), (o:Order {orderId: $orderId}) MERGE (d)-[:OWNS]->(o)', {
      dept: 'Operations',
      orderId,
    });

    conn.query('MATCH (o:Order {orderId: $orderId})-[r:REQUIRES]->(:Product) DELETE r', { orderId });
    conn.query(
      'MATCH (o:Order {orderId: $orderId}), (p:Product {productId: $productId}) MERGE (o)-[r:REQUIRES]->(p) SET r.quantity = $qty',
      { orderId, productId: order.productId, qty: Number(order.quantity ?? 0) }
    );

    // Exporter HANDLES Order
    conn.query('MATCH (:Exporter)-[r:HANDLES]->(o:Order {orderId: $orderId}) DELETE r', { orderId });
    if (exp) {
      conn.query(
        'MERGE (e:Exporter {exporterId: $exporterId}) SET e += $eProps WITH e MATCH (o:Order {orderId: $orderId}) MERGE (e)-[:HANDLES]->(o)',
        {
          exporterId: exp.exporterId,
          eProps: cleanGraphProps({
            exporterId: exp.exporterId,
            companyName: exp.companyName,
            contactPerson: exp.contactPerson || '',
            city: exp.city,
            country: exp.country || 'India',
          }),
          orderId,
        }
      );
    }

    // Order EXCLUDES_VENDOR
    conn.query('MATCH (o:Order {orderId: $orderId})-[r:EXCLUDES_VENDOR]->(:Vendor) DELETE r', { orderId });
    for (const vid of order.excludedVendorIds || []) {
      conn.query('MATCH (o:Order {orderId: $orderId}), (v:Vendor {vendorId: $vid}) MERGE (o)-[:EXCLUDES_VENDOR]->(v)', {
        orderId,
        vid,
      });
    }

    // Prune stale child nodes for this order then upsert current ones
    const activeRecIds = recs.map((r) => r.recId);
    conn.query(
      'MATCH (o:Order {orderId: $orderId})-[:HAS_RECOMMENDATION]->(r:PurchaseRecommendation) WHERE NOT r.recId IN $ids DETACH DELETE r',
      { orderId, ids: activeRecIds }
    );
    for (const r of recs) {
      conn.query('MERGE (rec:PurchaseRecommendation {recId: $recId}) SET rec += $props', {
        recId: r.recId,
        props: cleanGraphProps({
          recId: r.recId,
          orderId: r.orderId,
          materialId: r.materialId,
          totalQuantity: Number(r.totalQuantity ?? 0),
          totalValue: Number(r.totalValue ?? 0),
          status: r.status,
        }),
      });
      conn.query('MATCH (o:Order {orderId: $orderId}), (rec:PurchaseRecommendation {recId: $recId}) MERGE (o)-[:HAS_RECOMMENDATION]->(rec)', {
        orderId,
        recId: r.recId,
      });
      conn.query('MATCH (rec:PurchaseRecommendation {recId: $recId})-[rel:FOR_MATERIAL|SELECTS_VENDOR]->() DELETE rel', {
        recId: r.recId,
      });
      conn.query('MATCH (rec:PurchaseRecommendation {recId: $recId}), (m:Material {materialId: $matId}) MERGE (rec)-[:FOR_MATERIAL]->(m)', {
        recId: r.recId,
        matId: r.materialId,
      });
      for (const a of r.allocations || []) {
        if (!a.vendorId) continue;
        conn.query(
          'MATCH (rec:PurchaseRecommendation {recId: $recId}), (v:Vendor {vendorId: $vid}) MERGE (rec)-[rel:SELECTS_VENDOR]->(v) SET rel += $props',
          {
            recId: r.recId,
            vid: a.vendorId,
            props: cleanGraphProps({
              quantity: Number(a.quantity ?? 0),
              unitPrice: Number(a.unitPrice ?? 0),
              subtotal: Number(a.subtotal ?? 0),
              leadTimeDays: Number(a.leadTimeDays ?? 0),
              score: Number(a.score ?? 0),
              delayProbability: Number(a.delayProbability ?? 0),
            }),
          }
        );
      }
    }

    const activeDelIds = deliveries.map((d) => d.deliveryId);
    conn.query(
      'MATCH (o:Order {orderId: $orderId})-[:HAS_DELIVERY]->(d:Delivery) WHERE NOT d.deliveryId IN $ids DETACH DELETE d',
      { orderId, ids: activeDelIds }
    );
    for (const d of deliveries) {
      conn.query('MERGE (del:Delivery {deliveryId: $deliveryId}) SET del += $props', {
        deliveryId: d.deliveryId,
        props: cleanGraphProps({
          deliveryId: d.deliveryId,
          orderId: d.orderId,
          recId: d.recId || '',
          vehicleId: d.vehicleId,
          vendorId: d.vendorId,
          scheduledDays: Number(d.scheduledDays ?? 0),
          estimatedCost: Number(d.estimatedCost ?? 0),
          missesDueDate: Boolean(d.missesDueDate),
          status: d.status,
        }),
      });
      conn.query('MATCH (o:Order {orderId: $orderId}), (del:Delivery {deliveryId: $deliveryId}) MERGE (o)-[:HAS_DELIVERY]->(del)', {
        orderId,
        deliveryId: d.deliveryId,
      });
      conn.query('MATCH (del:Delivery {deliveryId: $deliveryId})-[rel:USES_VEHICLE|FROM_VENDOR]->() DELETE rel', {
        deliveryId: d.deliveryId,
      });
      conn.query('MATCH (del:Delivery {deliveryId: $deliveryId}), (veh:Vehicle {vehicleId: $vid}) MERGE (del)-[:USES_VEHICLE]->(veh)', {
        deliveryId: d.deliveryId,
        vid: d.vehicleId,
      });
      conn.query('MATCH (del:Delivery {deliveryId: $deliveryId}), (vn:Vendor {vendorId: $vid}) MERGE (del)-[:FROM_VENDOR]->(vn)', {
        deliveryId: d.deliveryId,
        vid: d.vendorId,
      });
    }

    const activeTaskIds = tasks.map((t) => t.taskId);
    conn.query(
      'MATCH (o:Order {orderId: $orderId})-[:HAS_TASK]->(t:WorkflowTask) WHERE NOT t.taskId IN $ids DETACH DELETE t',
      { orderId, ids: activeTaskIds }
    );
    for (const t of tasks) {
      conn.query('MERGE (d:Department {name: $dept})', { dept: t.department });
      conn.query('MERGE (tsk:WorkflowTask {taskId: $taskId}) SET tsk += $props', {
        taskId: t.taskId,
        props: cleanGraphProps({
          taskId: t.taskId,
          orderId: t.orderId,
          step: t.step,
          department: t.department,
          ownerAgent: t.ownerAgent,
          status: t.status,
          dueDate: t.dueDate ? new Date(t.dueDate).toISOString() : null,
          delayDays: Number(t.delayDays ?? 0),
        }),
      });
      conn.query('MATCH (o:Order {orderId: $orderId}), (tsk:WorkflowTask {taskId: $taskId}) MERGE (o)-[:HAS_TASK]->(tsk)', {
        orderId,
        taskId: t.taskId,
      });
      conn.query('MATCH (:Department)-[r:OWNS]->(tsk:WorkflowTask {taskId: $taskId}) DELETE r', { taskId: t.taskId });
      conn.query('MATCH (d:Department {name: $dept}), (tsk:WorkflowTask {taskId: $taskId}) MERGE (d)-[:OWNS]->(tsk)', {
        dept: t.department,
        taskId: t.taskId,
      });
    }
    for (const t of tasks) {
      conn.query('MATCH (tsk:WorkflowTask {taskId: $taskId})-[r:DEPENDS_ON]->(:WorkflowTask) DELETE r', { taskId: t.taskId });
      for (const depId of t.dependsOn || []) {
        conn.query('MATCH (tsk:WorkflowTask {taskId: $taskId}), (dep:WorkflowTask {taskId: $depId}) MERGE (tsk)-[:DEPENDS_ON]->(dep)', {
          taskId: t.taskId,
          depId,
        });
      }
    }

    if (passport) {
      conn.query('MERGE (dp:DecisionPassport {passportId: $passportId}) SET dp += $props', {
        passportId: passport.passportId,
        props: cleanGraphProps({
          passportId: passport.passportId,
          orderId: passport.orderId,
          riskTier: passport.riskTier,
          autonomyAction: passport.autonomyAction,
          selectedVendorId: passport.selectedVendorId || '',
          selectedSummary: passport.selectedSummary || '',
          totalValue: Number(passport.totalValue ?? 0),
          status: passport.status,
        }),
      });
      conn.query('MATCH (o:Order {orderId: $orderId}), (dp:DecisionPassport {passportId: $passportId}) MERGE (o)-[:HAS_PASSPORT]->(dp)', {
        orderId,
        passportId: passport.passportId,
      });
      conn.query('MATCH (dp:DecisionPassport {passportId: $passportId})-[r:SELECTS_VENDOR]->(:Vendor) DELETE r', {
        passportId: passport.passportId,
      });
      if (passport.selectedVendorId) {
        conn.query(
          'MATCH (dp:DecisionPassport {passportId: $passportId}), (v:Vendor {vendorId: $vid}) MERGE (dp)-[:SELECTS_VENDOR]->(v)',
          { passportId: passport.passportId, vid: passport.selectedVendorId }
        );
      }

      const activeApprIds = approvals.map((a) => a.approvalId);
      conn.query(
        'MATCH (dp:DecisionPassport {passportId: $passportId})-[:HAS_APPROVAL]->(a:Approval) WHERE NOT a.approvalId IN $ids DETACH DELETE a',
        { passportId: passport.passportId, ids: activeApprIds }
      );
      for (const a of approvals) {
        conn.query('MERGE (ap:Approval {approvalId: $approvalId}) SET ap += $props', {
          approvalId: a.approvalId,
          props: cleanGraphProps({
            approvalId: a.approvalId,
            passportId: a.passportId,
            orderId: a.orderId,
            recId: a.recId || '',
            title: a.title,
            riskTier: a.riskTier,
            recommendedVendorId: a.recommendedVendorId || '',
            modifiedVendorId: a.modifiedVendorId || '',
            estimatedCost: Number(a.estimatedCost ?? 0),
            status: a.status,
            decidedBy: a.decidedBy || '',
            decidedRole: a.decidedRole || '',
            comment: a.comment || '',
          }),
        });
        conn.query('MATCH (dp:DecisionPassport {passportId: $passportId}), (ap:Approval {approvalId: $approvalId}) MERGE (dp)-[:HAS_APPROVAL]->(ap)', {
          passportId: passport.passportId,
          approvalId: a.approvalId,
        });
        conn.query('MATCH (ap:Approval {approvalId: $approvalId})-[r:RECOMMENDS_VENDOR|MODIFIES_TO_VENDOR]->() DELETE r', {
          approvalId: a.approvalId,
        });
        if (a.recommendedVendorId) {
          conn.query('MATCH (ap:Approval {approvalId: $approvalId}), (v:Vendor {vendorId: $vid}) MERGE (ap)-[:RECOMMENDS_VENDOR]->(v)', {
            approvalId: a.approvalId,
            vid: a.recommendedVendorId,
          });
        }
        if (a.modifiedVendorId) {
          conn.query('MATCH (ap:Approval {approvalId: $approvalId}), (v:Vendor {vendorId: $vid}) MERGE (ap)-[:MODIFIES_TO_VENDOR]->(v)', {
            approvalId: a.approvalId,
            vid: a.modifiedVendorId,
          });
        }
      }
    }

    if (procBudget) {
      conn.query('MERGE (d:Department {name: $name}) SET d += $props', {
        name: 'Procurement',
        props: cleanGraphProps({
          name: 'Procurement',
          allocated: Number(procBudget.allocated ?? 0),
          spent: Number(procBudget.spent ?? 0),
          committed: Number(procBudget.committed ?? 0),
        }),
      });
    }
  });
}

async function syncVendorEntity(vendorId) {
  const [vendor, quotes] = await Promise.all([
    Vendor.findOne({ vendorId }).lean(),
    Quotation.find({ vendorId }).lean(),
  ]);
  if (!vendor) {
    await runWriteTransaction((conn) => {
      conn.query('MATCH (v:Vendor {vendorId: $vendorId}) DETACH DELETE v', { vendorId });
    });
    return;
  }

  await runWriteTransaction((conn) => {
    conn.query('MERGE (v:Vendor {vendorId: $vendorId}) SET v += $props', {
      vendorId,
      props: mapVendorProps(vendor),
    });
    conn.query('MATCH (v:Vendor {vendorId: $vendorId})-[r:SUPPLIES|PROVIDES_QUOTATION]->(:Material) DELETE r', {
      vendorId,
    });
    for (const q of quotes) {
      const qProps = cleanGraphProps({
        quoteId: q.quoteId,
        unitPrice: Number(q.unitPrice ?? 0),
        moq: Number(q.moq ?? 1),
        leadTimeDays: Number(q.leadTimeDays ?? 1),
        capacity: Number(q.capacity ?? 1),
        isMissingQuote: Boolean(q.isMissingQuote),
      });
      conn.query(
        'MATCH (v:Vendor {vendorId: $vendorId}), (m:Material {materialId: $matId}) MERGE (v)-[r:PROVIDES_QUOTATION {quoteId: $quoteId}]->(m) SET r += $props',
        { vendorId, matId: q.materialId, quoteId: q.quoteId, props: qProps }
      );
      if (!q.isMissingQuote) {
        conn.query(
          'MATCH (v:Vendor {vendorId: $vendorId}), (m:Material {materialId: $matId}) MERGE (v)-[r:SUPPLIES]->(m) SET r += $props',
          { vendorId, matId: q.materialId, props: qProps }
        );
      }
    }
  });
}

async function syncMaterialEntity(materialId) {
  const [mat, inv] = await Promise.all([
    Material.findOne({ materialId }).lean(),
    Inventory.findOne({ materialId }).lean(),
  ]);
  if (!mat) {
    await runWriteTransaction((conn) => {
      conn.query('MATCH (m:Material {materialId: $materialId}) DETACH DELETE m', { materialId });
    });
    return;
  }
  await runWriteTransaction((conn) => {
    conn.query('MERGE (m:Material {materialId: $materialId}) SET m += $props', {
      materialId,
      props: mapMaterialProps(mat, inv || {}),
    });
  });
}

async function syncProductEntity(productId) {
  const [product, boms] = await Promise.all([
    Product.findOne({ productId }).lean(),
    BOM.find({ productId }).lean(),
  ]);
  if (!product) {
    await runWriteTransaction((conn) => {
      conn.query('MATCH (p:Product {productId: $productId}) DETACH DELETE p', { productId });
    });
    return;
  }
  await runWriteTransaction((conn) => {
    conn.query('MERGE (p:Product {productId: $productId}) SET p += $props', {
      productId,
      props: cleanGraphProps({
        productId: product.productId,
        name: product.name,
        sku: product.sku,
        unit: product.unit || 'units',
        unitCost: Number(product.unitCost ?? 0),
        sellingPrice: Number(product.sellingPrice ?? 0),
        category: product.category || 'Furniture',
      }),
    });
    conn.query('MATCH (p:Product {productId: $productId})-[r:REQUIRES_MATERIAL]->(:Material) DELETE r', { productId });
    for (const b of boms) {
      conn.query(
        'MATCH (p:Product {productId: $productId}), (m:Material {materialId: $matId}) MERGE (p)-[r:REQUIRES_MATERIAL]->(m) SET r.quantityPerUnit = $qty',
        { productId, matId: b.materialId, qty: Number(b.quantityPerUnit ?? 1) }
      );
    }
  });
}

async function syncExporterEntity(exporterId) {
  const exp = await Exporter.findOne({ exporterId }).lean();
  if (!exp) {
    await runWriteTransaction((conn) => {
      conn.query('MATCH (e:Exporter {exporterId: $exporterId}) DETACH DELETE e', { exporterId });
    });
    return;
  }
  await runWriteTransaction((conn) => {
    conn.query('MERGE (e:Exporter {exporterId: $exporterId}) SET e += $props', {
      exporterId,
      props: cleanGraphProps({
        exporterId: exp.exporterId,
        companyName: exp.companyName,
        contactPerson: exp.contactPerson || '',
        city: exp.city,
        country: exp.country || 'India',
      }),
    });
  });
}

async function syncVehicleEntity(vehicleId) {
  const veh = await Vehicle.findOne({ vehicleId }).lean();
  if (!veh) {
    await runWriteTransaction((conn) => {
      conn.query('MATCH (v:Vehicle {vehicleId: $vehicleId}) DETACH DELETE v', { vehicleId });
    });
    return;
  }
  await runWriteTransaction((conn) => {
    conn.query('MERGE (v:Vehicle {vehicleId: $vehicleId}) SET v += $props', {
      vehicleId,
      props: cleanGraphProps({
        vehicleId: veh.vehicleId,
        name: veh.name,
        transporterName: veh.transporterName || 'In-House Fleet',
        plateNumber: veh.plateNumber || '',
        type: veh.type,
        capacityUnits: Number(veh.capacityUnits ?? 0),
        costPerKm: Number(veh.costPerKm ?? 0),
        available: Boolean(veh.available),
        baseLocation: veh.baseLocation || 'Chennai Hub',
      }),
    });
  });
}

async function syncPaymentEntity(paymentId) {
  const pay = await Payment.findOne({ paymentId }).lean();
  if (!pay) {
    await runWriteTransaction((conn) => {
      conn.query('MATCH (p:Payment {paymentId: $paymentId}) DETACH DELETE p', { paymentId });
    });
    return;
  }
  await runWriteTransaction((conn) => {
    const dept = pay.department || 'Procurement';
    conn.query('MERGE (d:Department {name: $dept})', { dept });
    conn.query('MERGE (p:Payment {paymentId: $paymentId}) SET p += $props', {
      paymentId,
      props: cleanGraphProps({
        paymentId: pay.paymentId,
        vendorId: pay.vendorId,
        invoiceNo: pay.invoiceNo,
        amount: Number(pay.amount ?? 0),
        dueDate: pay.dueDate ? new Date(pay.dueDate).toISOString() : null,
        status: pay.status,
        department: dept,
        anomalyReason: pay.anomalyReason || '',
      }),
    });
    conn.query('MATCH (:Vendor)-[r:HAS_PAYMENT]->(p:Payment {paymentId: $paymentId}) DELETE r', { paymentId });
    conn.query('MATCH (v:Vendor {vendorId: $vid}), (p:Payment {paymentId: $paymentId}) MERGE (v)-[:HAS_PAYMENT]->(p)', {
      vid: pay.vendorId,
      paymentId,
    });
    conn.query('MATCH (:Department)-[r:MANAGES_PAYMENT]->(p:Payment {paymentId: $paymentId}) DELETE r', { paymentId });
    conn.query('MATCH (d:Department {name: $dept}), (p:Payment {paymentId: $paymentId}) MERGE (d)-[:MANAGES_PAYMENT]->(p)', {
      dept,
      paymentId,
    });
  });
}

async function syncTaskEntity(taskId) {
  const t = await WorkflowTask.findOne({ taskId }).lean();
  if (!t) {
    await runWriteTransaction((conn) => {
      conn.query('MATCH (t:WorkflowTask {taskId: $taskId}) DETACH DELETE t', { taskId });
    });
    return;
  }
  await syncOrderSubgraph(t.orderId);
}

async function syncBudgetEntities() {
  const budgets = await Budget.find({}).lean();
  const budgetMap = Object.fromEntries(budgets.map((b) => [b.department, b]));
  await runWriteTransaction((conn) => {
    for (const name of DEPARTMENTS) {
      const b = budgetMap[name] || {};
      conn.query('MERGE (d:Department {name: $name}) SET d += $props', {
        name,
        props: cleanGraphProps({
          name,
          allocated: Number(b.allocated ?? 0),
          spent: Number(b.spent ?? 0),
          committed: Number(b.committed ?? 0),
        }),
      });
    }
  });
}

export async function executeSyncJob(entityType, entityId, operation = 'upsert') {
  if (!isRelateInitialized()) {
    throw new Error('Relate graph store is not initialized.');
  }

  if (entityType === 'full' || operation === 'rebuild') {
    return rebuildGraphFromMongo();
  }

  if (operation === 'delete') {
    const spec = ENTITY_DELETE_SPECS[entityType];
    if (!spec) throw new Error(`Unsupported entityType for delete: ${entityType}`);
    await runWriteTransaction((conn) => {
      conn.query(`MATCH (n:${spec.label} {${spec.key}: $id}) DETACH DELETE n`, { id: entityId });
    });
    return;
  }

  switch (entityType) {
    case 'order':
      return syncOrderSubgraph(entityId);
    case 'vendor':
      return syncVendorEntity(entityId);
    case 'material':
      return syncMaterialEntity(entityId);
    case 'product':
      return syncProductEntity(entityId);
    case 'exporter':
      return syncExporterEntity(entityId);
    case 'vehicle':
      return syncVehicleEntity(entityId);
    case 'payment':
      return syncPaymentEntity(entityId);
    case 'task':
      return syncTaskEntity(entityId);
    case 'budget':
      return syncBudgetEntities();
    default:
      throw new Error(`Unsupported entityType for sync: ${entityType}`);
  }
}

/**
 * Durable MongoDB-backed outbox enqueue + immediate best-effort sync.
 * Graph synchronization failures are recorded in `GraphSyncOutbox` & `AgentLog`
 * without corrupting or failing the primary MongoDB transaction.
 */
export async function syncGraphEntity(entityType, entityId, operation = 'upsert') {
  const eventId = `GSYNC-${Date.now()}-${Math.floor(Math.random() * 1000000)}`;
  await GraphSyncOutbox.create({
    eventId,
    entityType,
    entityId: String(entityId),
    operation,
    status: 'pending',
    attempts: 0,
  });

  try {
    await executeSyncJob(entityType, String(entityId), operation);
    await GraphSyncOutbox.updateOne({ eventId }, { status: 'done', attempts: 1, lastError: '' });
    return { synced: true, eventId };
  } catch (err) {
    const msg = err?.message || 'Relate graph sync failed';
    await GraphSyncOutbox.updateOne(
      { eventId },
      {
        status: 'failed',
        attempts: 1,
        lastError: msg.slice(0, 400),
        nextRetryAt: new Date(Date.now() + 2000),
      }
    ).catch(() => {});

    await AgentLog.create({
      logId: `LOG-GSYNC-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      orderId: entityType === 'order' ? String(entityId) : 'GRAPH_SYNC',
      agent: 'System',
      action: 'GRAPH_SYNC_DEFERRED',
      mode: 'deterministic',
      inputSummary: `${entityType}:${entityId} (${operation})`,
      outputSummary: msg.slice(0, 400),
      status: 'warning',
      durationMs: 0,
    }).catch(() => {});

    return { synced: false, eventId, error: msg };
  }
}

/**
 * Processes pending/failed MongoDB outbox events safely in FIFO order.
 */
export async function processPendingGraphOutbox({ force = false } = {}) {
  if (!isRelateInitialized()) return { processed: 0, succeeded: 0, failed: 0 };

  const now = new Date();
  const pending = await GraphSyncOutbox.find({ status: { $in: ['pending', 'failed'] } })
    .sort({ createdAt: 1 })
    .limit(100)
    .lean();

  let processed = 0;
  let succeeded = 0;
  let failed = 0;

  for (const job of pending) {
    if (!force && job.nextRetryAt && new Date(job.nextRetryAt) > now) continue;
    processed += 1;
    try {
      await executeSyncJob(job.entityType, job.entityId, job.operation);
      await GraphSyncOutbox.updateOne(
        { eventId: job.eventId },
        { status: 'done', attempts: (job.attempts || 0) + 1, lastError: '' }
      );
      succeeded += 1;
    } catch (err) {
      const nextAttempt = (job.attempts || 0) + 1;
      const delayMs = Math.min(60000, 1000 * 2 ** Math.min(6, nextAttempt));
      await GraphSyncOutbox.updateOne(
        { eventId: job.eventId },
        {
          status: 'failed',
          attempts: nextAttempt,
          lastError: String(err?.message || 'Retry failed').slice(0, 400),
          nextRetryAt: new Date(Date.now() + delayMs),
        }
      );
      failed += 1;
    }
  }

  return { processed, succeeded, failed };
}

export async function getGraphSyncStatus() {
  const [pending, failed, done, recentErrors] = await Promise.all([
    GraphSyncOutbox.countDocuments({ status: 'pending' }),
    GraphSyncOutbox.countDocuments({ status: 'failed' }),
    GraphSyncOutbox.countDocuments({ status: 'done' }),
    GraphSyncOutbox.find({ status: 'failed' }).sort({ updatedAt: -1 }).limit(5).lean(),
  ]);
  return {
    pending,
    failed,
    done,
    recentErrors: recentErrors.map((e) => ({
      eventId: e.eventId,
      entityType: e.entityType,
      entityId: e.entityId,
      attempts: e.attempts,
      lastError: e.lastError,
      nextRetryAt: e.nextRetryAt,
    })),
  };
}
