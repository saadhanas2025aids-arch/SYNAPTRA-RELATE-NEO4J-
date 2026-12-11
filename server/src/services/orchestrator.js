import {
  Approval,
  BOM,
  Budget,
  ConfigRule,
  DecisionPassport,
  Delivery,
  DemandHistory,
  Inventory,
  Material,
  Order,
  Payment,
  Product,
  PurchaseRecommendation,
  Quotation,
  Vehicle,
  Vendor,
  WorkflowCheckpoint,
  WorkflowTask,
} from '../models/index.js';
import { callGeminiAgent } from './geminiService.js';
import * as quant from './quantClient.js';
import { broadcastEvent, recordAgentLog, setAgentStatus } from '../utils/telemetry.js';
import {
  getDecisionLineageContext,
  getFinancialExposureContext,
  getMaterialDependencyContext,
  getOrderGraphContext,
  getRippleImpactFromGraph,
  getVehicleCommitmentContext,
  getVendorDependencyContext,
  getWorkflowDependencyContext,
  isRelateInitialized,
} from './relateGraphService.js';
import { syncGraphEntity } from './graphSyncService.js';

async function safeGraphRead(fn, fallback = null) {
  if (!isRelateInitialized()) return fallback;
  try {
    return await fn();
  } catch (err) {
    console.warn('[Relate] Graph context read fallback:', err?.message);
    return fallback;
  }
}

async function safeGraphSync(entityType, entityId, operation = 'upsert') {
  if (!isRelateInitialized()) return { synced: false, skipped: true };
  try {
    return await syncGraphEntity(entityType, entityId, operation);
  } catch (err) {
    console.warn(`[Relate] Graph sync warning (${entityType}:${entityId}):`, err?.message);
    return { synced: false, error: err?.message };
  }
}

export async function buildGraphSnapshot() {
  const [vendors, materials, quotations, products, boms, orders, deliveries, tasks] = await Promise.all([
    Vendor.find({}).lean(),
    Material.find({}).lean(),
    Quotation.find({}).lean(),
    Product.find({}).lean(),
    BOM.find({}).lean(),
    Order.find({}).lean(),
    Delivery.find({}).lean(),
    WorkflowTask.find({}).lean(),
  ]);
  const now = Date.now();
  return {
    vendors,
    materials,
    quotations,
    products,
    boms,
    orders: orders.map((o) => ({
      ...o,
      slackDays: Math.max(-5, Math.round((new Date(o.dueDate).getTime() - now) / 86400000)),
    })),
    deliveries,
    tasks,
  };
}

async function saveCheckpoint(orderId, currentState, sharedState, note) {
  const existing = await WorkflowCheckpoint.findOne({ orderId });
  if (existing) {
    existing.currentState = currentState;
    existing.sharedState = sharedState;
    existing.history.push({ state: currentState, timestamp: new Date(), note });
    await existing.save();
  } else {
    await WorkflowCheckpoint.create({
      orderId,
      currentState,
      sharedState,
      history: [{ state: currentState, timestamp: new Date(), note }],
    });
  }
}

async function capturePlanSnapshot(orderId) {
  const [order, passport, rec, delivery, vendors] = await Promise.all([
    Order.findOne({ orderId }).lean(),
    DecisionPassport.findOne({ orderId }).lean(),
    PurchaseRecommendation.findOne({ orderId }).sort({ createdAt: -1 }).lean(),
    Delivery.findOne({ orderId }).sort({ createdAt: -1 }).lean(),
    Vendor.find({}).lean(),
  ]);
  if (!order) return null;
  const vMap = Object.fromEntries(vendors.map((v) => [v.vendorId, v]));
  const alloc = rec?.allocations?.[0];
  const vendorId = passport?.selectedVendorId || alloc?.vendorId || '';
  const v = vMap[vendorId];
  return {
    capturedAt: new Date().toISOString(),
    status: order.status,
    riskScore: order.riskScore ?? 0,
    riskTier: passport?.riskTier || 'medium',
    vendorId,
    vendorName: v?.name || alloc?.vendorName || 'None / Blocked',
    unitPrice: alloc?.unitPrice ?? null,
    leadTimeDays: alloc?.leadTimeDays ?? delivery?.scheduledDays ?? null,
    reliability: v?.reliability ?? alloc?.reliability ?? null,
    totalCost: passport?.totalValue ?? rec?.totalValue ?? 0,
    transportCost: delivery?.estimatedCost ?? 0,
    vehicleId: delivery?.vehicleId || '',
    selectedSummary: passport?.selectedSummary || order.blockingConstraint || `Order ${order.status}`,
    reasoning: passport?.reasoning || '',
    blockingConstraint: order.blockingConstraint || '',
  };
}

export async function runOrderPipeline(orderId, options = {}) {
  const { previousPlan = null, preserveHistory = null } = options;
  const order = await Order.findOne({ orderId });
  if (!order) throw new Error(`Order ${orderId} not found`);

  const existingPassport = await DecisionPassport.findOne({ orderId }).lean();
  const effectivePrevPlan = previousPlan || existingPassport?.previousPlan || null;
  const existingHistory = Array.isArray(preserveHistory) ? preserveHistory : existingPassport?.replanHistory || [];

  // Supersede previous draft recommendations & deliveries so replan stays clean
  await Promise.all([
    PurchaseRecommendation.updateMany({ orderId, status: { $in: ['draft', 'awaiting_approval'] } }, { status: 'superseded' }),
    Delivery.updateMany({ orderId, status: 'draft' }, { status: 'superseded' }),
  ]);
  order.blockingConstraint = '';

  const cfg = (await ConfigRule.findOne({ key: 'global' }).lean()) || {
    approvalValueThreshold: 100000,
    quoteOutlierMultiplier: 1.45,
    procurementWeights: { price: 0.3, leadTime: 0.25, reliability: 0.25, quality: 0.15, availability: 0.05 },
  };

  const dueInDays = Math.max(1, Math.ceil((new Date(order.dueDate).getTime() - Date.now()) / 86400000));
  const product = await Product.findOne({ productId: order.productId }).lean();
  const boms = await BOM.find({ productId: order.productId }).lean();
  const [materials, inventories, vendors, quotations, vehicles, budgets, payments, demandHist] = await Promise.all([
    Material.find({}).lean(),
    Inventory.find({}).lean(),
    Vendor.find({}).lean(),
    Quotation.find({}).lean(),
    Vehicle.find({}).lean(),
    Budget.find({}).lean(),
    Payment.find({}).lean(),
    DemandHistory.find({ productId: order.productId }).sort({ date: 1 }).lean(),
  ]);

  const matMap = Object.fromEntries(materials.map((m) => [m.materialId, m]));
  const invMap = Object.fromEntries(inventories.map((i) => [i.materialId, i]));
  const vendorMap = Object.fromEntries(vendors.map((v) => [v.vendorId, v]));

  // ---------------- STEP 1: ORCHESTRATOR -> INVENTORY AGENT ----------------
  setAgentStatus('Orchestrator', 'running', `Dispatching ${orderId} to Inventory Agent`);
  order.status = 'received';
  await order.save();
  await saveCheckpoint(orderId, 'received', { excludedVendorIds: order.excludedVendorIds }, 'Pipeline started');

  setAgentStatus('Inventory', 'running', `Checking BOM & stock for ${order.quantity}x ${product?.name}`);
  const shortages = [];
  const reservations = [];

  for (const b of boms) {
    const inv = invMap[b.materialId] || { onHand: 0, reserved: 0 };
    const mat = matMap[b.materialId];
    const available = Math.max(0, inv.onHand - inv.reserved);
    const needed = Math.ceil(b.quantityPerUnit * order.quantity);
    if (available < needed) {
      shortages.push({
        materialId: b.materialId,
        materialName: mat?.name || b.materialId,
        needed,
        available,
        shortageQty: needed - available,
        reorderPoint: mat?.reorderPoint || 0,
      });
    } else {
      reservations.push({ materialId: b.materialId, materialName: mat?.name || b.materialId, reserveQty: needed });
    }
  }

  const [forecastRes, graphMaterialContention] = await Promise.all([
    quant.forecastDemand(order.productId, demandHist),
    safeGraphRead(async () => {
      const contexts = await Promise.all(
        boms.map((b) => getMaterialDependencyContext(b.materialId, orderId, 10))
      );
      return contexts
        .filter(Boolean)
        .map((ctx) => ({
          materialId: ctx.material.materialId,
          competingOrdersCount: ctx.competingOrders.length,
          competingDemandQty: ctx.competingDemandQty,
          availableAfterContention: ctx.availableAfterContention,
          dependentProductsCount: ctx.dependentProducts.length,
        }));
    }, []),
  ]);

  const invAgentOut = await callGeminiAgent({
    agentName: 'Inventory',
    roleDescription: 'Checks BOM requirements, detects stock shortages, and reviews 14-day demand forecast.',
    trustedFacts: {
      orderId,
      quantity: order.quantity,
      shortages,
      reservations,
      forecast14d: forecastRes.total14d,
      graphMaterialContention: graphMaterialContention.filter((c) => c.competingOrdersCount > 0),
    },
    untrustedData: { customer: order.customer, notes: order.notes },
    fallbackFn: () => ({
      status: shortages.length ? 'warning' : 'success',
      findings: shortages.length
        ? shortages.map((s) => `${s.materialName}: need ${s.needed}, available ${s.available}, shortage ${s.shortageQty}.`)
        : ['All BOM materials sufficient in warehouse stock.'],
      recommendation: shortages.length
        ? `Trigger Procurement Agent for ${shortages[0].shortageQty} ${shortages[0].materialName}.`
        : 'Auto-reserve materials and complete order without procurement.',
      confidence: 0.94,
    }),
  });

  await recordAgentLog({
    orderId,
    agent: 'Inventory',
    action: 'BOM_SHORTAGE_AND_FORECAST',
    mode: invAgentOut.mode,
    inputSummary: `${order.quantity} units of ${product?.name}`,
    outputSummary: invAgentOut.findings.join(' '),
    status: invAgentOut.status,
    durationMs: invAgentOut.durationMs,
  });
  setAgentStatus('Inventory', invAgentOut.status === 'warning' ? 'warning' : 'idle', 'BOM check complete', invAgentOut.mode);

  // Low-risk automatic path when no shortage exists! (FR-9.2)
  if (shortages.length === 0) {
    const existingChk = await WorkflowCheckpoint.findOne({ orderId }).lean();
    if (!existingChk?.sharedState?.reservationsDone) {
      for (const r of reservations) {
        await Inventory.updateOne({ materialId: r.materialId }, { $inc: { reserved: r.reserveQty } });
      }
    }
    order.status = 'completed';
    order.riskScore = 14;
    order.llmModeUsed = invAgentOut.mode === 'gemini' ? 'gemini' : 'rule_fallback';
    order.agentStates = { Inventory: invAgentOut };
    await order.save();
    await saveCheckpoint(orderId, 'completed', { reservations, reservationsDone: true }, 'Low-risk auto-reserved and completed');

    const nextHistory = previousPlan
      ? [
          ...existingHistory.slice(-4),
          {
            replannedAt: new Date().toISOString(),
            fromVendor: previousPlan.vendorName,
            fromCost: previousPlan.totalCost,
            toVendor: 'In-House Warehouse Stock',
            toCost: 0,
            toRiskScore: 14,
          },
        ]
      : existingHistory;

    const passport = await DecisionPassport.findOneAndUpdate(
      { orderId },
      {
        passportId: `PSP-${orderId}`,
        orderId,
        riskTier: 'low',
        autonomyAction: 'auto_executed',
        selectedSummary: `Auto-reserved ${reservations.length} BOM materials from warehouse inventory`,
        reasoning: invAgentOut.recommendation,
        factors: reservations.map((r) => ({ label: r.materialName, value: `${r.reserveQty} reserved` })),
        constraintsApplied: ['All BOM quantities <= available stock'],
        rulesTriggered: ['LOW_RISK_AUTONOMOUS_EXECUTION'],
        toolSources: ['Inventory.BOM_Check', 'Quant.HoltWinters_Forecast', 'Relate.MaterialContention'],
        totalValue: 0,
        ...(effectivePrevPlan ? { previousPlan: effectivePrevPlan } : {}),
        replanHistory: nextHistory,
        status: 'approved',
      },
      { upsert: true, new: true }
    );

    await recordAgentLog({
      orderId,
      agent: 'Orchestrator',
      action: 'LOW_RISK_AUTO_EXECUTION',
      mode: invAgentOut.mode,
      inputSummary: 'Zero material shortages detected',
      outputSummary: 'Reserved inventory automatically and completed order.',
      status: 'success',
      durationMs: 22,
    });
    await Promise.all([
      ...reservations.map((r) => safeGraphSync('material', r.materialId)),
      safeGraphSync('order', orderId),
    ]);
    setAgentStatus('Orchestrator', 'idle', 'Standing by', invAgentOut.mode);
    broadcastEvent('order_updated', { orderId, status: order.status });
    return { order, passport, autoCompleted: true, previousPlan: effectivePrevPlan };
  }

  // ---------------- STEP 2: PROCUREMENT AGENT ----------------
  order.status = 'sourcing';
  await order.save();
  const primaryShortage = shortages[0];
  setAgentStatus('Procurement', 'running', `Scoring vendors & optimizing ${primaryShortage.shortageQty} ${primaryShortage.materialId}`);

  const excludedSet = new Set(order.excludedVendorIds || []);
  const rawQuotes = quotations.filter((q) => q.materialId === primaryShortage.materialId && !excludedSet.has(q.vendorId));

  const [graphOrderCtx, graphMatCtx, graphVendorContexts] = await Promise.all([
    safeGraphRead(() => getOrderGraphContext(orderId), null),
    safeGraphRead(() => getMaterialDependencyContext(primaryShortage.materialId, orderId, 10), null),
    safeGraphRead(async () => {
      const list = await Promise.all(
        [...new Set(rawQuotes.map((q) => q.vendorId))].slice(0, 10).map((vid) => getVendorDependencyContext(vid, 10))
      );
      return list.filter(Boolean).map((v) => ({
        vendorId: v.vendor.vendorId,
        vendorName: v.vendor.name,
        activeOrderCount: v.activeOrderAllocations.length,
        rejectionCount: v.exclusionAndRejectionHistory.length,
        flaggedPaymentsCount: v.flaggedPaymentsCount,
      }));
    }, []),
  ]);

  const candidates = await Promise.all(
    rawQuotes.map(async (q) => {
      const v = vendorMap[q.vendorId] || { name: q.vendorId, reliability: 0.85, quality: 0.85, distanceKm: 200, isPreferred: false, injectedDelayDays: 0 };
      const effectiveLead = q.leadTimeDays + (v.injectedDelayDays || 0);
      const delayRes = await quant.predictDelay({
        vendorId: q.vendorId,
        reliability: v.reliability,
        promisedDays: effectiveLead,
        orderSize: primaryShortage.shortageQty,
        distanceKm: v.distanceKm,
        seasonIndex: 2,
      });
      return {
        vendorId: q.vendorId,
        vendorName: v.name,
        unitPrice: q.unitPrice,
        moq: q.moq,
        leadTimeDays: effectiveLead,
        capacity: q.capacity,
        reliability: v.reliability,
        quality: v.quality,
        distanceKm: v.distanceKm,
        isPreferred: v.isPreferred,
        isMissingQuote: q.isMissingQuote,
        delayProbability: delayRes.lateProbability,
        delayDrivers: delayRes.topDrivers,
      };
    })
  );

  const scoreRes = await quant.scoreVendors({
    requiredQty: primaryShortage.shortageQty,
    maxLeadTimeDays: dueInDays,
    weights: cfg.procurementWeights,
    candidates,
  });

  const procBudget = budgets.find((b) => b.department === 'Procurement') || { allocated: 1200000, spent: 0, committed: 0 };
  const budgetAvailable = Math.max(0, procBudget.allocated - procBudget.spent - procBudget.committed);

  const optRes = await quant.optimizePurchase({
    requiredQty: primaryShortage.shortageQty,
    budgetAvailable,
    maxLeadTimeDays: dueInDays,
    candidates: scoreRes.ranked,
  });

  // Handle Infeasible Plan (FR-8.3, MR-20, ER-4, T11)
  if (!optRes.feasible) {
    order.status = 'delayed';
    order.blockingConstraint = optRes.blockingConstraint;
    order.riskScore = 95;
    await order.save();
    await saveCheckpoint(orderId, 'delayed', { shortages, blockingConstraint: optRes.blockingConstraint }, 'Infeasible procurement plan');

    const passport = await DecisionPassport.findOneAndUpdate(
      { orderId },
      {
        passportId: `PSP-${orderId}`,
        orderId,
        riskTier: 'high',
        autonomyAction: 'approval_required',
        selectedSummary: `BLOCKED: ${optRes.blockingConstraint}`,
        reasoning: `Mathematical optimizer found no feasible supplier plan within ${dueInDays} day(s) and budget ₹${budgetAvailable.toLocaleString('en-IN')}.`,
        factors: [
          { label: 'Required Material', value: `${primaryShortage.shortageQty} ${primaryShortage.materialName}` },
          { label: 'Order Window', value: `${dueInDays} day(s)` },
          { label: 'Excluded Vendors', value: `${scoreRes.excluded.length} vendor(s)` },
        ],
        constraintsApplied: scoreRes.excluded.map((e) => `${e.vendorName}: ${e.reason}`),
        rulesTriggered: ['INFEASIBLE_CONSTRAINT_ESCALATION'],
        toolSources: ['Quant.TOPSIS_Score', 'Quant.PuLP_Optimizer', 'Relate.GraphContext'],
        totalValue: 0,
        ...(effectivePrevPlan ? { previousPlan: effectivePrevPlan } : {}),
        replanHistory: previousPlan
          ? [
              ...existingHistory.slice(-4),
              {
                replannedAt: new Date().toISOString(),
                fromVendor: previousPlan.vendorName,
                fromCost: previousPlan.totalCost,
                toVendor: 'Blocked / Escalated',
                toCost: 0,
                toRiskScore: 95,
              },
            ]
          : existingHistory,
        status: 'active',
      },
      { upsert: true, new: true }
    );

    await Approval.findOneAndUpdate(
      { orderId, status: 'pending' },
      {
        approvalId: `APR-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
        passportId: passport.passportId,
        orderId,
        title: `Human Escalation: Infeasible Plan for ${orderId}`,
        triggerRules: ['INFEASIBLE_CONSTRAINT_ESCALATION'],
        riskTier: 'high',
        estimatedCost: 0,
        status: 'pending',
      },
      { upsert: true, new: true }
    );

    await recordAgentLog({
      orderId,
      agent: 'Procurement',
      action: 'INFEASIBLE_PLAN_ESCALATION',
      mode: 'deterministic',
      inputSummary: `${primaryShortage.shortageQty} units due in ${dueInDays}d`,
      outputSummary: optRes.blockingConstraint,
      status: 'error',
      durationMs: optRes.durationMs || 25,
    });
    setAgentStatus('Procurement', 'error', 'Infeasible constraint escalated');
    setAgentStatus('Orchestrator', 'warning', 'Awaiting human intervention');
    await safeGraphSync('order', orderId);
    broadcastEvent('order_updated', { orderId, status: order.status });
    return { order, passport, feasible: false, blockingConstraint: optRes.blockingConstraint, previousPlan: effectivePrevPlan };
  }

  const primaryAlloc = optRes.allocations[0];
  const runnerUp = scoreRes.ranked[1];
  const tradeoffText = runnerUp
    ? `${primaryAlloc.vendorName} (₹${primaryAlloc.unitPrice}/u, ${primaryAlloc.leadTimeDays}d) vs ${runnerUp.vendorName} (₹${runnerUp.unitPrice}/u, ${runnerUp.leadTimeDays}d).`
    : 'Single feasible supplier available.';

  const procAgentOut = await callGeminiAgent({
    agentName: 'Procurement',
    roleDescription: 'Compares ranked suppliers, explains TOPSIS/PuLP purchase plan and trade-offs.',
    trustedFacts: {
      shortage: primaryShortage,
      allocations: optRes.allocations,
      totalValue: optRes.totalCost,
      rankedTop3: scoreRes.ranked.slice(0, 3),
      excluded: scoreRes.excluded,
      tradeoffText,
      graphContext: {
        excludedVendors: graphOrderCtx?.excludedVendors || [],
        vendorConcentrationAndHistory: graphVendorContexts,
        alternativeGraphSuppliers: (graphMatCtx?.suppliers || []).filter((s) => s.activelySupplies).slice(0, 5),
      },
    },
    untrustedData: { vendorNames: scoreRes.ranked.map((r) => r.vendorName) },
    fallbackFn: () => ({
      status: 'success',
      findings: [
        `Evaluated ${candidates.length} vendor(s); excluded ${scoreRes.excluded.length}.`,
        `Optimal PuLP allocation: ${optRes.allocations.map((a) => `${a.quantity} from ${a.vendorName} @ ₹${a.unitPrice}`).join(', ')}.`,
      ],
      recommendation: `Draft PO for ₹${optRes.totalCost.toLocaleString('en-IN')}. ${tradeoffText}`,
      confidence: 0.91,
    }),
  });

  await recordAgentLog({
    orderId,
    agent: 'Procurement',
    action: 'VENDOR_SCORING_AND_OPTIMIZATION',
    mode: procAgentOut.mode,
    inputSummary: `Shortage ${primaryShortage.shortageQty} ${primaryShortage.materialId}`,
    outputSummary: procAgentOut.recommendation,
    status: procAgentOut.status,
    durationMs: procAgentOut.durationMs,
  });
  setAgentStatus('Procurement', 'idle', 'Draft PO ready', procAgentOut.mode);

  const rec = await PurchaseRecommendation.create({
    recId: `REC-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
    orderId,
    materialId: primaryShortage.materialId,
    allocations: optRes.allocations,
    totalQuantity: primaryShortage.shortageQty,
    totalValue: optRes.totalCost,
    status: 'draft',
  });

  // ---------------- STEP 3: PARALLEL TRANSPORT + FINANCE + OPERATIONS (FR-2.2) ----------------
  setAgentStatus('Transport', 'running', 'Assigning fleet vehicle');
  setAgentStatus('Finance', 'running', 'Auditing budget & quote anomalies');
  setAgentStatus('Operations', 'running', 'Tracing ripple dependencies');

  // Ensure tasks exist for this order
  let orderTasks = await WorkflowTask.find({ orderId }).lean();
  if (orderTasks.length === 0) {
    const tBase = Date.now();
    orderTasks = await WorkflowTask.insertMany([
      { taskId: `TSK-${orderId}-1`, orderId, step: 'Material Procurement & Receiving', department: 'Procurement', ownerAgent: 'Procurement', status: 'in_progress', dueDate: new Date(tBase + primaryAlloc.leadTimeDays * 86400000), dependsOn: [] },
      { taskId: `TSK-${orderId}-2`, orderId, step: 'Production & Assembly', department: 'Operations', ownerAgent: 'Operations', status: 'pending', dueDate: new Date(tBase + Math.max(primaryAlloc.leadTimeDays + 1, dueInDays - 1) * 86400000), dependsOn: [`TSK-${orderId}-1`] },
      { taskId: `TSK-${orderId}-3`, orderId, step: 'Outbound Customer Delivery', department: 'Transport', ownerAgent: 'Transport', status: 'pending', dueDate: order.dueDate, dependsOn: [`TSK-${orderId}-2`] },
    ]);
  }

  // Sync draft recommendation & workflow tasks into Relate before parallel reads
  await safeGraphSync('order', orderId);

  const primaryVendor = vendorMap[primaryAlloc.vendorId] || { distanceKm: 180 };
  const [transportPlan, anomalyReport, graphVehicles, graphFinanceExposure, graphWorkflowDeps, relateRipple] = await Promise.all([
    quant.optimizeTransport({
      requiredUnits: primaryShortage.shortageQty,
      distanceKm: primaryVendor.distanceKm || 180,
      leadTimeDays: primaryAlloc.leadTimeDays,
      dueInDays,
      vehicles,
    }),
    quant.detectAnomalies({
      payments,
      quotations: quotations.filter((q) => q.materialId === primaryShortage.materialId),
      quoteOutlierMultiplier: cfg.quoteOutlierMultiplier || 1.45,
    }),
    safeGraphRead(() => getVehicleCommitmentContext(null, 15), []),
    safeGraphRead(() => getFinancialExposureContext([primaryAlloc.vendorId], 15), null),
    safeGraphRead(() => getWorkflowDependencyContext(orderId, 25), null),
    safeGraphRead(
      () => getRippleImpactFromGraph({ triggerType: 'order', triggerId: orderId, delayDays: primaryVendor.injectedDelayDays || 0, limit: 35 }),
      null
    ),
  ]);

  let rippleRes = relateRipple;
  if (!rippleRes || !rippleRes.nodes?.length) {
    const graphSnapshot = await buildGraphSnapshot();
    rippleRes = await quant.analyzeRipple({
      triggerType: 'order',
      triggerId: orderId,
      delayDays: primaryVendor.injectedDelayDays || 0,
      snapshot: graphSnapshot,
    });
  }

  const [transAgentOut, finAgentOut, opsAgentOut] = await Promise.all([
    callGeminiAgent({
      agentName: 'Transport',
      roleDescription: 'Assigns vehicle and checks delivery timeline against order due date.',
      trustedFacts: {
        transportPlan,
        dueInDays,
        exporter: graphOrderCtx?.exporter || null,
        activeVehicleCommitments: (graphVehicles || [])
          .filter((v) => v.activeCommitmentCount > 0)
          .map((v) => ({ vehicleId: v.vehicle.vehicleId, activeCount: v.activeCommitmentCount, hasConflict: v.hasActiveConflict })),
      },
      fallbackFn: () => ({
        status: transportPlan.missesDueDate || !transportPlan.feasible ? 'warning' : 'success',
        findings: transportPlan.feasible
          ? [`Assigned ${transportPlan.vehicleName}; ETA ${transportPlan.scheduledDays}d (cost ₹${transportPlan.estimatedCost}).`]
          : [transportPlan.blockingConstraint],
        recommendation: transportPlan.missesDueDate ? 'Plan misses due date; escalate to manager.' : 'Schedule transport draft.',
        confidence: 0.9,
      }),
    }),
    callGeminiAgent({
      agentName: 'Finance',
      roleDescription: 'Checks procurement budget headroom and flags anomalous quotes or overdue payables.',
      trustedFacts: {
        poValue: optRes.totalCost,
        budgetAvailable,
        threshold: cfg.approvalValueThreshold,
        quoteFlags: anomalyReport.quoteFlags,
        vendorPaymentFlags: anomalyReport.paymentFlags.filter((p) => p.vendorId === primaryAlloc.vendorId),
        graphVendorExposure: graphFinanceExposure?.vendorSpendExposure || [],
      },
      fallbackFn: () => {
        const flags = [
          ...anomalyReport.quoteFlags.map((q) => q.reason),
          ...anomalyReport.paymentFlags.filter((p) => p.vendorId === primaryAlloc.vendorId).map((p) => `${p.paymentId}: ${p.reasons.join(', ')}`),
        ];
        return {
          status: flags.length > 0 || optRes.totalCost > budgetAvailable ? 'warning' : 'success',
          findings: flags.length ? flags : [`Budget headroom ₹${budgetAvailable.toLocaleString('en-IN')} sufficient.`],
          recommendation: flags.length ? 'Attach finance anomaly flags to approval passport.' : 'Budget verified.',
          confidence: 0.93,
        };
      },
    }),
    callGeminiAgent({
      agentName: 'Operations',
      roleDescription: 'Evaluates production task dependencies and cross-department graph ripple impact.',
      trustedFacts: {
        taskCount: orderTasks.length,
        delayedOrBlockedTasks: graphWorkflowDeps?.delayedOrBlockedCount ?? 0,
        workflowDeps: (graphWorkflowDeps?.tasks || []).map((t) => ({ taskId: t.taskId, status: t.status, department: t.department, dependsOn: t.dependsOn })),
        topImpacts: (rippleRes.impacts || []).slice(0, 4),
      },
      fallbackFn: () => ({
        status: (rippleRes.impacts || []).some((i) => i.severityBand === 'CRITICAL') ? 'warning' : 'success',
        findings: (rippleRes.impacts || []).slice(0, 3).map((i) => `${i.label} (${i.type}, hop ${i.hopDistance}, severity ${i.severityScore})`),
        recommendation: 'Monitor production start dependency on inbound raw material delivery.',
        confidence: 0.89,
      }),
    }),
  ]);

  await Promise.all([
    recordAgentLog({ orderId, agent: 'Transport', action: 'VEHICLE_ASSIGNMENT', mode: transAgentOut.mode, inputSummary: `${primaryShortage.shortageQty} units`, outputSummary: transAgentOut.findings.join(' '), status: transAgentOut.status, durationMs: transAgentOut.durationMs }),
    recordAgentLog({ orderId, agent: 'Finance', action: 'BUDGET_AND_ANOMALY_CHECK', mode: finAgentOut.mode, inputSummary: `PO ₹${optRes.totalCost}`, outputSummary: finAgentOut.findings.join(' '), status: finAgentOut.status, durationMs: finAgentOut.durationMs }),
    recordAgentLog({ orderId, agent: 'Operations', action: 'RIPPLE_AND_DEPENDENCY_CHECK', mode: opsAgentOut.mode, inputSummary: `${orderTasks.length} workflow tasks`, outputSummary: opsAgentOut.findings.join(' '), status: opsAgentOut.status, durationMs: opsAgentOut.durationMs }),
  ]);

  setAgentStatus('Transport', transAgentOut.status === 'warning' ? 'warning' : 'idle', 'Schedule drafted', transAgentOut.mode);
  setAgentStatus('Finance', finAgentOut.status === 'warning' ? 'warning' : 'idle', 'Audit complete', finAgentOut.mode);
  setAgentStatus('Operations', opsAgentOut.status === 'warning' ? 'warning' : 'idle', 'Dependencies mapped', opsAgentOut.mode);

  if (transportPlan.feasible) {
    await Delivery.create({
      deliveryId: `DEL-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      orderId,
      recId: rec.recId,
      vehicleId: transportPlan.vehicleId,
      vendorId: primaryAlloc.vendorId,
      scheduledDays: transportPlan.scheduledDays,
      estimatedCost: transportPlan.estimatedCost,
      missesDueDate: transportPlan.missesDueDate,
      status: 'draft',
    });
  }

  // ---------------- STEP 4: WHAT-IF MONTE CARLO + RISK AUTONOMY + DECISION PASSPORT ----------------
  const simOptions = [];
  simOptions.push({
    label: `Recommended: ${primaryAlloc.vendorName}`,
    vendorId: primaryAlloc.vendorId,
    totalCost: optRes.totalCost + (transportPlan.estimatedCost || 0),
    leadTimeDays: primaryAlloc.leadTimeDays,
    reliability: vendorMap[primaryAlloc.vendorId]?.reliability || 0.85,
  });
  const fastestOther = [...scoreRes.ranked]
    .filter((r) => r.vendorId !== primaryAlloc.vendorId)
    .sort((a, b) => a.leadTimeDays - b.leadTimeDays || b.score - a.score)[0];
  if (fastestOther) {
    simOptions.push({
      label: `Switch: ${fastestOther.vendorName}`,
      vendorId: fastestOther.vendorId,
      totalCost: fastestOther.unitPrice * primaryShortage.shortageQty + (transportPlan.estimatedCost || 0),
      leadTimeDays: fastestOther.leadTimeDays,
      reliability: fastestOther.reliability,
    });
    simOptions.push({
      label: `Split 50/50: ${primaryAlloc.vendorName.split(' ')[0]} + ${fastestOther.vendorName.split(' ')[0]}`,
      vendorId: primaryAlloc.vendorId,
      totalCost:
        Math.round(((primaryAlloc.unitPrice + fastestOther.unitPrice) / 2) * primaryShortage.shortageQty) +
        (transportPlan.estimatedCost || 0),
      leadTimeDays: Math.ceil((primaryAlloc.leadTimeDays + fastestOther.leadTimeDays) / 2),
      reliability: (primaryAlloc.reliability || 0.85) * 0.5 + fastestOther.reliability * 0.5,
    });
  }
  const simRes = await quant.runWhatIfSimulation({
    requiredQty: primaryShortage.shortageQty,
    dueInDays,
    options: simOptions,
    trials: 500,
  });

  // Approval Rules Engine (Section 9)
  const rulesTriggered = [];
  if (optRes.totalCost > cfg.approvalValueThreshold) {
    rulesTriggered.push(`PURCHASE_VALUE > ₹${cfg.approvalValueThreshold.toLocaleString('en-IN')}`);
  }
  const allFinanceFlags = [
    ...anomalyReport.quoteFlags.map((q) => q.reason),
    ...anomalyReport.paymentFlags.filter((p) => p.vendorId === primaryAlloc.vendorId).map((p) => `${p.paymentId}: ${p.reasons.join(', ')}`),
  ];
  if (allFinanceFlags.length > 0) {
    rulesTriggered.push('FINANCE_ANOMALY_FLAG');
  }
  const cheapest = [...scoreRes.ranked].sort((a, b) => a.unitPrice - b.unitPrice)[0];
  if (cheapest && primaryAlloc.vendorId !== cheapest.vendorId && !vendorMap[primaryAlloc.vendorId]?.isPreferred) {
    rulesTriggered.push('NON_PREFERRED_OR_HIGHER_COST_VENDOR');
  }
  if (transportPlan.missesDueDate || !transportPlan.feasible) {
    rulesTriggered.push('PLAN_MISSES_DUE_DATE');
  }

  const needsApproval = rulesTriggered.length > 0;
  const riskTier = needsApproval ? (optRes.totalCost > cfg.approvalValueThreshold || transportPlan.missesDueDate ? 'high' : 'medium') : 'low';
  const riskScore = Math.min(
    99,
    Math.round(
      30 +
        (primaryAlloc.delayProbability || 0.15) * 40 +
        (allFinanceFlags.length ? 15 : 0) +
        (dueInDays - primaryAlloc.leadTimeDays <= 1 ? 15 : 0)
    )
  );

  const decisionLineage = await safeGraphRead(() => getDecisionLineageContext(orderId, 10), null);

  const orchOut = await callGeminiAgent({
    agentName: 'Orchestrator',
    roleDescription: 'Consolidates specialist agent findings into a clear executive Decision Passport rationale.',
    trustedFacts: {
      orderId,
      totalCost: optRes.totalCost,
      selectedVendor: primaryAlloc.vendorName,
      rulesTriggered,
      financeFlags: allFinanceFlags,
      tradeoffText,
      priorLineage: decisionLineage
        ? {
            excludedVendors: decisionLineage.excludedVendors?.map((v) => v.vendorId) || [],
            priorApprovalsCount: decisionLineage.approvals?.length || 0,
          }
        : null,
    },
    fallbackFn: () => ({
      status: needsApproval ? 'warning' : 'success',
      findings: [
        `Consolidated Inventory, Procurement, Transport, Finance, and Operations for ${orderId}.`,
        needsApproval ? `Triggered rules: ${rulesTriggered.join(', ')}.` : 'All thresholds within low-risk autonomy.',
      ],
      recommendation: needsApproval
        ? `Pause for manager approval on ${primaryAlloc.vendorName} (₹${optRes.totalCost.toLocaleString('en-IN')}).`
        : `Auto-approved ${primaryAlloc.vendorName} within threshold.`,
      confidence: 0.92,
    }),
  });

  const passport = await DecisionPassport.findOneAndUpdate(
    { orderId },
    {
      passportId: `PSP-${orderId}`,
      orderId,
      riskTier,
      autonomyAction: needsApproval ? 'approval_required' : 'auto_executed',
      selectedVendorId: primaryAlloc.vendorId,
      selectedSummary: `Procure ${primaryShortage.shortageQty.toLocaleString('en-IN')} ${primaryShortage.materialName} via ${primaryAlloc.vendorName} (₹${optRes.totalCost.toLocaleString('en-IN')})`,
      reasoning: orchOut.recommendation,
      tradeoffSummary: tradeoffText,
      factors: [
        { label: 'Net Shortage', value: `${primaryShortage.shortageQty} ${primaryShortage.materialId}` },
        { label: 'Selected Price', value: `₹${primaryAlloc.unitPrice}/unit` },
        { label: 'Total PO Value', value: `₹${optRes.totalCost.toLocaleString('en-IN')}` },
        { label: 'Lead Time vs Due', value: `${primaryAlloc.leadTimeDays}d vs ${dueInDays}d` },
        { label: 'Delay Prob (ML)', value: `${Math.round((primaryAlloc.delayProbability || 0.15) * 100)}%` },
      ],
      constraintsApplied: [
        ...scoreRes.excluded.map((e) => `Excluded ${e.vendorName}: ${e.reason}`),
        `Budget Headroom: ₹${budgetAvailable.toLocaleString('en-IN')}`,
        transportPlan.feasible ? `Vehicle ${transportPlan.vehicleId} assigned` : transportPlan.blockingConstraint,
      ],
      alternatives: scoreRes.ranked.slice(0, 4).map((r) => ({
        vendorId: r.vendorId,
        vendorName: r.vendorName,
        unitPrice: r.unitPrice,
        totalCost: r.unitPrice * primaryShortage.shortageQty,
        leadTimeDays: r.leadTimeDays,
        reliability: r.reliability,
        score: r.score,
        delayProbability: r.delayProbability,
      })),
      whatIfScenarios: simRes.scenarios || [],
      mlDrivers: candidates.find((c) => c.vendorId === primaryAlloc.vendorId)?.delayDrivers || [],
      rulesTriggered,
      toolSources: ['Inventory.BOM_Check', 'Quant.TOPSIS_Score', 'Quant.RF_Delay', 'Quant.PuLP_MILP', 'Relate.Cypher_Graph', 'Quant.MonteCarlo_500'],
      financeFlags: allFinanceFlags,
      totalValue: optRes.totalCost,
      ...(effectivePrevPlan ? { previousPlan: effectivePrevPlan } : {}),
      replanHistory: previousPlan
        ? [
            ...existingHistory.slice(-4),
            {
              replannedAt: new Date().toISOString(),
              fromVendor: previousPlan.vendorName,
              fromCost: previousPlan.totalCost,
              toVendor: primaryAlloc.vendorName,
              toCost: optRes.totalCost,
              toRiskScore: riskScore,
            },
          ]
        : existingHistory,
      status: needsApproval ? 'active' : 'approved',
    },
    { upsert: true, new: true }
  );

  if (needsApproval) {
    rec.status = 'awaiting_approval';
    await rec.save();
    await Approval.updateMany({ orderId, status: 'pending' }, { status: 'rejected', comment: 'Superseded by replan' });
    await Approval.create({
      approvalId: `APR-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
      passportId: passport.passportId,
      orderId,
      recId: rec.recId,
      title: `Approve PO for ${orderId} (${primaryShortage.shortageQty} ${primaryShortage.materialId})`,
      triggerRules: rulesTriggered,
      riskTier,
      recommendedVendorId: primaryAlloc.vendorId,
      recommendedQuantity: primaryShortage.shortageQty,
      estimatedCost: optRes.totalCost,
      status: 'pending',
    });
    order.status = 'awaiting_approval';
  } else {
    rec.status = 'approved';
    await rec.save();
    await Budget.updateOne({ department: 'Procurement' }, { $inc: { committed: optRes.totalCost } });
    order.status = 'executing';
  }

  order.riskScore = riskScore;
  order.llmModeUsed = orchOut.mode === 'gemini' ? 'gemini' : 'rule_fallback';
  order.agentStates = { Inventory: invAgentOut, Procurement: procAgentOut, Transport: transAgentOut, Finance: finAgentOut, Operations: opsAgentOut, Orchestrator: orchOut };
  await order.save();
  await saveCheckpoint(orderId, order.status, { recId: rec.recId, selectedVendorId: primaryAlloc.vendorId, excludedVendorIds: order.excludedVendorIds }, 'Consolidated decision passport');

  await safeGraphSync('order', orderId);

  await recordAgentLog({
    orderId,
    agent: 'Orchestrator',
    action: needsApproval ? 'HITL_CHECKPOINT_PAUSE' : 'AUTONOMOUS_EXECUTION',
    mode: orchOut.mode,
    inputSummary: `Risk ${riskScore}/100 | Rules: ${rulesTriggered.length}`,
    outputSummary: orchOut.recommendation,
    status: needsApproval ? 'info' : 'success',
    durationMs: orchOut.durationMs,
  });

  setAgentStatus('Orchestrator', 'idle', needsApproval ? 'Awaiting human approval' : 'Standing by', orchOut.mode);
  broadcastEvent('order_updated', { orderId, status: order.status });
  return { order, passport, needsApproval, previousPlan: effectivePrevPlan };
}

/**
 * Re-plans an order cleanly: snapshots the previous plan for side-by-side comparison,
 * excludes the currently selected vendor if an alternate eligible supplier exists
 * (or cycles exclusions cleanly if exhausted), and reruns the 6-agent pipeline.
 */
export async function replanOrder(orderId, { mode = 'alternate', resetExclusions = false, extendDays = 0, user } = {}) {
  const order = await Order.findOne({ orderId });
  if (!order) throw new Error(`Order ${orderId} not found`);

  const previousPlan = await capturePlanSnapshot(orderId);
  const existingPassport = await DecisionPassport.findOne({ orderId }).lean();
  const latestRec = await PurchaseRecommendation.findOne({ orderId }).sort({ createdAt: -1 }).lean();

  if (Number(extendDays) > 0) {
    const baseMs = Math.max(Date.now(), new Date(order.dueDate).getTime());
    order.dueDate = new Date(baseMs + Number(extendDays) * 86400000);
    order.excludedVendorIds = [];
  } else if (resetExclusions) {
    order.excludedVendorIds = [];
  } else if (mode === 'alternate' && previousPlan?.vendorId) {
    const excluded = new Set(order.excludedVendorIds || []);
    excluded.add(previousPlan.vendorId);

    if (latestRec?.materialId) {
      const remainingQuotes = await Quotation.find({
        materialId: latestRec.materialId,
        isMissingQuote: false,
        vendorId: { $nin: [...excluded] },
      }).lean();

      if (remainingQuotes.length > 0) {
        order.excludedVendorIds = [...excluded];
      } else {
        // Cycled through all available suppliers -> reset exclusion list to re-evaluate full market
        order.excludedVendorIds = [];
      }
    }
  }

  await order.save();

  const result = await runOrderPipeline(orderId, {
    previousPlan,
    preserveHistory: existingPassport?.replanHistory || [],
  });

  await recordAgentLog({
    orderId,
    agent: 'Orchestrator',
    action: 'ORDER_REPLANNED_WITH_DIFF',
    mode: 'deterministic',
    inputSummary: `${user?.name || 'User'} triggered re-plan (${mode}). Prev: ${previousPlan?.vendorName || 'None'}`,
    outputSummary: `New plan: ${result.passport?.selectedSummary || result.order?.status}`,
    status: 'info',
    durationMs: 35,
  });

  return result;
}

/**
 * Handles Manager Approve / Reject (Self-Recovery) / Modify (FR-13, F9, F10).
 */
export async function handleApprovalDecision(approvalId, { action, vendorId, quantity, comment = '', user }) {
  const approval = await Approval.findOne({ approvalId });
  if (!approval) throw new Error('Approval request not found');
  if (approval.status !== 'pending') throw new Error(`Approval already ${approval.status}`);

  const order = await Order.findOne({ orderId: approval.orderId });
  const cfg = await ConfigRule.findOne({ key: 'global' });

  approval.decidedBy = user.name;
  approval.decidedRole = user.role;
  approval.decidedAt = new Date();
  approval.comment = comment;

  if (action === 'approve') {
    approval.status = 'approved';
    await approval.save();
    await PurchaseRecommendation.updateOne({ recId: approval.recId }, { status: 'approved' });
    await DecisionPassport.updateOne({ passportId: approval.passportId }, { status: 'approved' });
    await Delivery.updateMany({ orderId: order.orderId, status: 'draft' }, { status: 'scheduled' });
    await Budget.updateOne({ department: 'Procurement' }, { $inc: { committed: approval.estimatedCost } });
    order.status = 'executing';
    await order.save();

    // Feedback weight adaptation (F10 / MR-24)
    if (cfg && approval.recommendedVendorId) {
      const chosenVendor = await Vendor.findOne({ vendorId: approval.recommendedVendorId }).lean();
      if (chosenVendor && chosenVendor.reliability >= 0.92 && cfg.procurementWeights.reliability < 0.45) {
        const before = { ...cfg.procurementWeights.toObject() };
        cfg.procurementWeights.reliability = Number((cfg.procurementWeights.reliability + 0.02).toFixed(2));
        cfg.procurementWeights.price = Number((cfg.procurementWeights.price - 0.02).toFixed(2));
        cfg.weightHistory.push({
          timestamp: new Date(),
          reason: `Approved high-reliability vendor ${chosenVendor.name}`,
          before,
          after: { ...cfg.procurementWeights.toObject() },
        });
        await cfg.save();
      }
    }

    await safeGraphSync('order', order.orderId);

    await recordAgentLog({
      orderId: order.orderId,
      agent: 'HumanApproval',
      action: 'APPROVAL_GRANTED',
      mode: 'deterministic',
      inputSummary: `${user.name} (${user.role})`,
      outputSummary: `Approved ${approval.recommendedVendorId} (₹${approval.estimatedCost.toLocaleString('en-IN')}). ${comment}`,
      status: 'success',
      durationMs: 12,
    });
    broadcastEvent('order_updated', { orderId: order.orderId, status: 'executing' });
    return { status: 'approved', order };
  }

  if (action === 'modify') {
    const newVendorId = vendorId || approval.recommendedVendorId;
    const newQty = Number(quantity || approval.recommendedQuantity);
    const rec = approval.recId ? await PurchaseRecommendation.findOne({ recId: approval.recId }).lean() : null;
    const quote =
      (rec?.materialId
        ? await Quotation.findOne({ vendorId: newVendorId, materialId: rec.materialId, isMissingQuote: false }).lean()
        : null) || (await Quotation.findOne({ vendorId: newVendorId, isMissingQuote: false }).lean());
    if (!quote) throw new Error(`No active quotation found for ${newVendorId}`);
    if (newQty < quote.moq || newQty > quote.capacity) {
      throw new Error(`Modified quantity ${newQty} violates vendor bounds (MOQ ${quote.moq}, Capacity ${quote.capacity}).`);
    }
    const newCost = newQty * quote.unitPrice;
    approval.status = 'modified';
    approval.modifiedVendorId = newVendorId;
    approval.modifiedQuantity = newQty;
    await approval.save();

    await PurchaseRecommendation.updateOne({ recId: approval.recId }, { status: 'approved', totalQuantity: newQty, totalValue: newCost });
    await DecisionPassport.updateOne({ passportId: approval.passportId }, { status: 'modified', selectedVendorId: newVendorId, totalValue: newCost });
    await Budget.updateOne({ department: 'Procurement' }, { $inc: { committed: newCost } });
    order.status = 'executing';
    await order.save();

    await safeGraphSync('order', order.orderId);

    await recordAgentLog({
      orderId: order.orderId,
      agent: 'HumanApproval',
      action: 'APPROVAL_MODIFIED_AND_REVALIDATED',
      mode: 'deterministic',
      inputSummary: `${user.name} modified to ${newVendorId} x ${newQty}`,
      outputSummary: `Re-validated MOQ/capacity. Approved PO value ₹${newCost.toLocaleString('en-IN')}.`,
      status: 'info',
      durationMs: 18,
    });
    broadcastEvent('order_updated', { orderId: order.orderId, status: 'executing' });
    return { status: 'modified', order, newCost };
  }

  // ---------------- REJECT -> SELF-RECOVERY & AUTOMATIC REPLANNING (F9 / T4) ----------------
  const previousPlan = await capturePlanSnapshot(order.orderId);
  const prevPassport = await DecisionPassport.findOne({ orderId: order.orderId }).lean();

  approval.status = 'rejected';
  await approval.save();
  await PurchaseRecommendation.updateOne({ recId: approval.recId }, { status: 'rejected' });
  await DecisionPassport.updateOne({ passportId: approval.passportId }, { status: 'rejected' });

  if (approval.recommendedVendorId && !order.excludedVendorIds.includes(approval.recommendedVendorId)) {
    order.excludedVendorIds.push(approval.recommendedVendorId);
  }
  order.status = 'sourcing';
  await order.save();

  // Bounded weight adaptation when rejecting cheaper/lower-reliability vendor
  if (cfg && approval.recommendedVendorId) {
    const rejectedV = await Vendor.findOne({ vendorId: approval.recommendedVendorId }).lean();
    if (rejectedV && rejectedV.reliability < 0.85 && cfg.procurementWeights.reliability < 0.45) {
      const before = { ...cfg.procurementWeights.toObject() };
      cfg.procurementWeights.reliability = Number((cfg.procurementWeights.reliability + 0.03).toFixed(2));
      cfg.procurementWeights.price = Number((cfg.procurementWeights.price - 0.03).toFixed(2));
      cfg.weightHistory.push({
        timestamp: new Date(),
        reason: `Rejected ${rejectedV.name} (${Math.round(rejectedV.reliability * 100)}% reliability) -> boosted reliability weight`,
        before,
        after: { ...cfg.procurementWeights.toObject() },
      });
      await cfg.save();
    }
  }

  await safeGraphSync('order', order.orderId);

  await recordAgentLog({
    orderId: order.orderId,
    agent: 'HumanApproval',
    action: 'APPROVAL_REJECTED_SELF_RECOVERY',
    mode: 'deterministic',
    inputSummary: `Rejected ${approval.recommendedVendorId}. Reason: ${comment || 'Manager override'}`,
    outputSummary: `Orchestrator excluded ${approval.recommendedVendorId} and triggered automatic replanning.`,
    status: 'warning',
    durationMs: 15,
  });

  const replanResult = await runOrderPipeline(order.orderId, {
    previousPlan,
    preserveHistory: prevPassport?.replanHistory || [],
  });
  return { status: 'replanned', excludedVendorId: approval.recommendedVendorId, previousPlan, replanResult };
}
