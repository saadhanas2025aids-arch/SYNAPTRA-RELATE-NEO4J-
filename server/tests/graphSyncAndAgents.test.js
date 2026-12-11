import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'synaptra-int-test-'));
const tempGraphDir = path.join(tempRoot, 'graph-store');

process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/cs01_enterprise_ops_relate_test';
process.env.RELATE_DB_PATH = tempGraphDir;
process.env.GEMINI_API_KEY = '';
process.env.QUANT_URL = 'http://127.0.0.1:18099'; // Force deterministic JS fallbacks without external Quant dependency

import app, { ensureInitialized } from '../src/app.js';
import { signUserToken } from '../src/middleware/rbac.js';
import {
  AgentLog,
  Approval,
  GraphSyncOutbox,
  Inventory,
  Order,
  User,
  Vendor,
} from '../src/models/index.js';
import { resetAndSeedDatabase } from '../src/seed/seedData.js';
import {
  closeRelateGraph,
  getGraphOverview,
  getMaterialDependencyContext,
  getOrderGraphContext,
  getVendorDependencyContext,
  initRelateGraph,
  readQuery,
} from '../src/services/relateGraphService.js';
import {
  getGraphSyncStatus,
  processPendingGraphOutbox,
  rebuildGraphFromMongo,
  syncGraphEntity,
} from '../src/services/graphSyncService.js';
import { handleApprovalDecision, runOrderPipeline } from '../src/services/orchestrator.js';

let server;
let baseUrl;
let adminToken;
let opsToken;

before(async () => {
  await ensureInitialized({ trainQuant: false });
  await resetAndSeedDatabase();
  await rebuildGraphFromMongo();

  const [adminUser, opsUser] = await Promise.all([
    User.findOne({ role: 'admin' }).lean(),
    User.findOne({ role: 'operations' }).lean(),
  ]);
  adminToken = signUserToken(adminUser);
  opsToken = signUserToken(opsUser);

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await closeRelateGraph().catch(() => {});
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase().catch(() => {});
    await mongoose.disconnect().catch(() => {});
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('MongoDB -> Relate full rebuild is repeatable without duplicate nodes or relationships', async () => {
  const firstOverview = await getGraphOverview();
  assert.equal(firstOverview.status, 'ok');
  assert.ok(firstOverview.nodeCount > 30);

  await rebuildGraphFromMongo();
  const secondOverview = await getGraphOverview();
  assert.equal(secondOverview.nodeCount, firstOverview.nodeCount);
  assert.equal(secondOverview.relationshipCount, firstOverview.relationshipCount);

  // Verify core seeded relationships exist from real MongoDB data
  const ordCtx = await getOrderGraphContext('ORD-2026-001');
  assert.equal(ordCtx.order.orderId, 'ORD-2026-001');
  assert.equal(ordCtx.product.productId, 'PROD-CHAIR');
  assert.equal(ordCtx.exporter.exporterId, 'EXP-HORIZON');
  assert.ok(ordCtx.materials.length >= 5);
  assert.ok(ordCtx.recommendations.length >= 1);
  assert.ok(ordCtx.tasks.length >= 4);
  assert.equal(ordCtx.lineage.passport.passportId, 'PSP-ORD-2026-001');
  assert.equal(ordCtx.lineage.approvals[0].approvalId, 'APR-001');
});

test('Incremental sync handles updates, deletions, and outbox recovery after simulated graph outage', async () => {
  // 1. Update vendor delay and sync
  await Vendor.updateOne({ vendorId: 'VND-TITAN' }, { injectedDelayDays: 2 });
  const syncRes = await syncGraphEntity('vendor', 'VND-TITAN');
  assert.equal(syncRes.synced, true);
  const vendCtx = await getVendorDependencyContext('VND-TITAN');
  assert.equal(Number(vendCtx.vendor.injectedDelayDays), 2);

  // 2. Simulate Relate outage -> outbox queues failed sync without breaking MongoDB write
  await closeRelateGraph();
  await Inventory.updateOne({ materialId: 'MAT-SCREW' }, { $inc: { onHand: 50 } });
  const deferred = await syncGraphEntity('material', 'MAT-SCREW');
  assert.equal(deferred.synced, false);

  const outboxStatusBefore = await getGraphSyncStatus();
  assert.ok(outboxStatusBefore.failed >= 1);

  const deferredLog = await AgentLog.findOne({ action: 'GRAPH_SYNC_DEFERRED' }).lean();
  assert.ok(deferredLog);

  // 3. Reopen Relate and replay outbox recovery
  await initRelateGraph({ dbPath: tempGraphDir });
  const replay = await processPendingGraphOutbox({ force: true });
  assert.ok(replay.succeeded >= 1);

  const matCtx = await getMaterialDependencyContext('MAT-SCREW');
  assert.equal(Number(matCtx.material.onHand), 2050);

  // 4. Deletion sync removes obsolete node & relationships
  const delSync = await syncGraphEntity('vendor', 'VND-NOQUOTE', 'delete');
  assert.equal(delSync.synced, true);
  const deletedRead = await readQuery('MATCH (v:Vendor {vendorId: $vid}) RETURN v', { vid: 'VND-NOQUOTE' });
  assert.equal(deletedRead.rows.length, 0);

  // Restore clean seeded state for subsequent agent tests
  await resetAndSeedDatabase();
  await rebuildGraphFromMongo();
});

test('All 6 existing agents integrate Relate shared context and preserve approval/replan rules', async () => {
  // 1. Low-risk in-stock order -> Inventory auto-reserves & completes
  await Order.create({
    orderId: 'ORD-TEST-AUTO',
    customer: 'Deccan Export Ventures',
    exporterId: 'EXP-DECCAN',
    productId: 'PROD-PANEL',
    quantity: 10,
    dueDate: new Date(Date.now() + 7 * 86400000),
    deliveryLocation: 'Chennai',
    status: 'received',
  });
  const autoRes = await runOrderPipeline('ORD-TEST-AUTO');
  assert.equal(autoRes.autoCompleted, true);
  assert.equal(autoRes.order.status, 'completed');

  const autoGraph = await getOrderGraphContext('ORD-TEST-AUTO');
  assert.equal(autoGraph.order.status, 'completed');
  assert.equal(autoGraph.exporter.exporterId, 'EXP-DECCAN');

  // 2. High-value shortage order -> All 6 agents run and pause in awaiting_approval
  await Order.create({
    orderId: 'ORD-TEST-HITL',
    customer: 'Horizon Tech Parks',
    exporterId: 'EXP-HORIZON',
    productId: 'PROD-CHAIR',
    quantity: 1100,
    dueDate: new Date(Date.now() + 6 * 86400000),
    deliveryLocation: 'Bengaluru',
    status: 'received',
  });
  const hitlRes = await runOrderPipeline('ORD-TEST-HITL');
  assert.equal(hitlRes.needsApproval, true);
  assert.equal(hitlRes.order.status, 'awaiting_approval');
  assert.ok(hitlRes.passport.toolSources.includes('Relate.Cypher_Graph'));

  const hitlGraph = await getOrderGraphContext('ORD-TEST-HITL');
  assert.ok(hitlGraph.recommendations.length >= 1);
  assert.ok(hitlGraph.deliveries.length >= 1);
  assert.equal(hitlGraph.tasks.length, 3);
  assert.equal(hitlGraph.lineage.approvals.length, 1);

  // 3. Reject approval -> Self-recovery excludes vendor in Relate & replans cleanly
  const pendingApproval = await Approval.findOne({ orderId: 'ORD-TEST-HITL', status: 'pending' }).lean();
  const rejectRes = await handleApprovalDecision(pendingApproval.approvalId, {
    action: 'reject',
    comment: 'Test Relate self-recovery',
    user: { name: 'Test Admin', role: 'admin' },
  });
  assert.equal(rejectRes.status, 'replanned');

  const afterRejectGraph = await getOrderGraphContext('ORD-TEST-HITL');
  assert.ok(afterRejectGraph.excludedVendors.some((v) => v.vendorId === rejectRes.excludedVendorId));
});

test('Graph API endpoints enforce auth, RBAC, validation, and return real bounded Relate data', async () => {
  // 1. Unauthenticated -> 401
  const unauthRes = await fetch(`${baseUrl}/api/graph/health`);
  assert.equal(unauthRes.status, 401);

  // 2. Non-admin rebuild -> 403
  const forbiddenRes = await fetch(`${baseUrl}/api/admin/graph/rebuild`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${opsToken}` },
  });
  assert.equal(forbiddenRes.status, 403);

  // 3. Invalid params -> 400
  const badParamRes = await fetch(`${baseUrl}/api/graph?triggerType=invalid&limit=500`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(badParamRes.status, 400);

  // 4. Valid authenticated Graph API calls -> 200
  const endpoints = [
    '/api/graph/health',
    '/api/graph/overview',
    '/api/graph/orders/ORD-2026-001',
    '/api/graph/orders/ORD-2026-001/lineage',
    '/api/graph/vendors/VND-APEX',
    '/api/graph/materials/MAT-SCREW',
    '/api/graph/vehicles/VEH-TRK-02',
    '/api/graph/workflows/ORD-2026-001',
    '/api/graph?triggerType=order&triggerId=ORD-2026-001&limit=20',
  ];

  for (const ep of endpoints) {
    const res = await fetch(`${baseUrl}${ep}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(res.status, 200, `Expected 200 for ${ep}, got ${res.status}`);
    const body = await res.json();
    assert.ok(body && typeof body === 'object');
    if (ep.startsWith('/api/graph?')) {
      assert.equal(body.source, 'relate-graph');
      assert.ok(Array.isArray(body.nodes) && body.nodes.length > 0);
      assert.ok(Array.isArray(body.edges) && body.edges.length > 0);
      assert.ok(body.nodes.length <= 25);
    }
  }
});
