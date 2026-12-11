import express from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import {
  AgentLog,
  Approval,
  BOM,
  Budget,
  ConfigRule,
  DecisionPassport,
  Delivery,
  DeliveryHistory,
  DemandHistory,
  Inventory,
  Material,
  Order,
  Payment,
  Product,
  PurchaseRecommendation,
  Quotation,
  User,
  Vehicle,
  Vendor,
  Exporter,
  WorkflowCheckpoint,
  WorkflowTask,
} from '../models/index.js';
import { requireAuth, requirePermission, signUserToken } from '../middleware/rbac.js';
import { getAgentStates, recordAgentLog, registerSseClient } from '../utils/telemetry.js';
import { buildGraphSnapshot, handleApprovalDecision, replanOrder, runOrderPipeline } from '../services/orchestrator.js';
import { callGeminiAgent, isLlmActive, runNaturalLanguageAssistant } from '../services/geminiService.js';
import { computeIndianRouteOptions } from '../services/routeMapService.js';
import * as quant from '../services/quantClient.js';
import {
  clampLimit,
  getDecisionLineageContext,
  getGraphOverview,
  getMaterialDependencyContext,
  getOrderGraphContext,
  getRelateHealth,
  getRippleImpactFromGraph,
  getVehicleCommitmentContext,
  getVendorDependencyContext,
  getWorkflowDependencyContext,
  isRelateInitialized,
} from '../services/relateGraphService.js';
import {
  getGraphSyncStatus,
  rebuildGraphFromMongo,
  syncGraphEntity,
} from '../services/graphSyncService.js';
import { resetAndSeedDatabase } from '../seed/seedData.js';

const router = express.Router();

// ---------------- AUTH & RBAC ----------------
router.post('/auth/register', async (req, res) => {
  const schema = z.object({
    name: z.string().trim().min(2, 'Full name must be at least 2 characters'),
    email: z.string().trim().email('Valid email address is required'),
    password: z.string().min(6, 'Password must be at least 6 characters'),
    role: z.enum(['inventory', 'procurement', 'transport', 'finance', 'operations', 'manager', 'admin'], {
      errorMap: () => ({ message: 'Please select a valid enterprise role.' }),
    }),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
  }

  const { name, email, password, role } = parsed.data;
  const normalizedEmail = email.toLowerCase();
  const existing = await User.findOne({ email: normalizedEmail }).lean();
  if (existing) {
    return res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });
  }

  const deptMap = {
    inventory: { department: 'Inventory', title: 'Inventory Head' },
    procurement: { department: 'Procurement', title: 'Supplier / Procurement Head' },
    transport: { department: 'Transport', title: 'Delivery / Transport Head' },
    finance: { department: 'Finance', title: 'Finance Head' },
    operations: { department: 'Operations', title: 'Operations Head' },
    manager: { department: 'Management', title: 'Manager / Approver' },
    admin: { department: 'Administration', title: 'System Admin' },
  };
  const passwordHash = await bcrypt.hash(password, 8);
  const user = await User.create({
    userId: `USR-${Date.now()}-${Math.floor(10 + Math.random() * 89)}`,
    name,
    email: normalizedEmail,
    passwordHash,
    role,
    department: deptMap[role].department,
    title: deptMap[role].title,
  });

  await recordAgentLog({
    agent: 'System',
    action: 'USER_REGISTERED',
    inputSummary: `${name} (${normalizedEmail})`,
    outputSummary: `Registered new MongoDB account with role: ${role}`,
    status: 'info',
  });

  const token = signUserToken(user);
  res.status(201).json({
    token,
    user: {
      userId: user.userId,
      name: user.name,
      email: user.email,
      role: user.role,
      department: user.department,
      title: user.title,
    },
  });
});

router.post('/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });
  const normalizedEmail = String(email).trim().toLowerCase();
  const user = await User.findOne({ email: normalizedEmail }).lean();
  if (!user) return res.status(401).json({ error: 'Invalid credentials.' });
  const valid = await bcrypt.compare(String(password), user.passwordHash);
  if (!valid) return res.status(401).json({ error: 'Invalid credentials.' });

  const token = signUserToken(user);
  res.json({
    token,
    user: { userId: user.userId, name: user.name, email: user.email, role: user.role, department: user.department, title: user.title },
  });
});

router.post('/auth/demo-switch', async (req, res) => {
  if (process.env.DEMO_MODE === 'false') {
    return res.status(403).json({ error: 'Demo persona switching is disabled.' });
  }
  const { role } = req.body || {};
  const user = await User.findOne({ role }).lean();
  if (!user) return res.status(404).json({ error: `Role "${role}" user not found.` });
  const token = signUserToken(user);
  res.json({
    token,
    user: { userId: user.userId, name: user.name, email: user.email, role: user.role, department: user.department, title: user.title },
  });
});

router.get('/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// ---------------- USERS (CREATE & LIST) ----------------
router.get('/users', requireAuth, async (req, res) => {
  const users = await User.find({}, { passwordHash: 0, __v: 0 }).sort({ createdAt: -1 }).lean();
  res.json(users);
});

router.post('/users', requireAuth, requirePermission('users:write'), async (req, res) => {
  const schema = z.object({
    name: z.string().trim().min(2, 'Full name must be at least 2 characters'),
    email: z.string().trim().email('Valid email address is required'),
    password: z.string().min(6, 'Password must be at least 6 characters'),
    role: z.enum(['inventory', 'procurement', 'transport', 'finance', 'operations', 'manager', 'admin']),
    department: z.string().trim().optional(),
    title: z.string().trim().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
  }
  const { name, email, password, role } = parsed.data;
  const normalizedEmail = email.toLowerCase();
  const existing = await User.findOne({ email: normalizedEmail }).lean();
  if (existing) {
    return res.status(409).json({ error: 'An account with this email already exists.' });
  }
  const deptMap = {
    inventory: { department: 'Inventory', title: 'Inventory Head' },
    procurement: { department: 'Procurement', title: 'Supplier / Procurement Head' },
    transport: { department: 'Transport', title: 'Delivery / Transport Head' },
    finance: { department: 'Finance', title: 'Finance Head' },
    operations: { department: 'Operations', title: 'Operations Head' },
    manager: { department: 'Management', title: 'Manager / Approver' },
    admin: { department: 'Administration', title: 'System Admin' },
  };
  const passwordHash = await bcrypt.hash(password, 8);
  const created = await User.create({
    userId: `USR-${Date.now()}-${Math.floor(10 + Math.random() * 89)}`,
    name,
    email: normalizedEmail,
    passwordHash,
    role,
    department: parsed.data.department || deptMap[role].department,
    title: parsed.data.title || deptMap[role].title,
  });
  await recordAgentLog({
    agent: 'System',
    action: 'USER_CREATED_BY_USER',
    inputSummary: `${req.user.name} added ${name} (${normalizedEmail})`,
    outputSummary: `Created user with role: ${role}`,
    status: 'info',
  });
  res.status(201).json({
    userId: created.userId,
    name: created.name,
    email: created.email,
    role: created.role,
    department: created.department,
    title: created.title,
  });
});

// ---------------- EXPORTERS / CUSTOMER COMPANIES ----------------
router.get('/exporters', requireAuth, async (req, res) => {
  const exporters = await Exporter.find({}).sort({ createdAt: -1 }).lean();
  res.json(exporters);
});

router.post('/exporters', requireAuth, requirePermission('exporters:write'), async (req, res) => {
  const schema = z.object({
    companyName: z.string().trim().min(2, 'Company / Exporter name is required'),
    city: z.string().trim().min(2, 'City / Hub is required'),
    country: z.string().trim().optional().default('India'),
    contactPerson: z.string().trim().optional().default(''),
    gstNumber: z.string().trim().optional().default(''),
    email: z.string().trim().optional().default(''),
    notes: z.string().trim().optional().default(''),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
  }
  const d = parsed.data;
  const exporterId = `EXP-${d.companyName.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)}-${Math.floor(10 + Math.random() * 89)}`;
  const exp = await Exporter.create({ exporterId, ...d });
  if (isRelateInitialized()) await syncGraphEntity('exporter', exp.exporterId);
  await recordAgentLog({
    agent: 'Operations',
    action: 'EXPORTER_CREATED_BY_USER',
    inputSummary: `${req.user.name} registered exporter ${d.companyName}`,
    outputSummary: `Location: ${d.city}, ${d.country}`,
    status: 'info',
  });
  res.status(201).json(exp);
});

// ---------------- SSE STREAM ----------------
router.get('/stream', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  if (process.env.VERCEL) {
    res.write('retry: 8000\n');
    const unsubscribe = registerSseClient(res);
    setTimeout(() => {
      unsubscribe();
      res.end();
    }, 1500);
    return;
  }
  const unsubscribe = registerSseClient(res);
  req.on('close', unsubscribe);
});

// ---------------- DASHBOARD OVERVIEW ----------------
router.get('/dashboard', requireAuth, async (req, res) => {
  const [orders, inventories, materials, approvals, tasks, budgets, payments, quotations, cfg, quantHealth, llmActive] = await Promise.all([
    Order.find({}).sort({ createdAt: -1 }).lean(),
    Inventory.find({}).lean(),
    Material.find({}).lean(),
    Approval.find({ status: 'pending' }).lean(),
    WorkflowTask.find({}).lean(),
    Budget.find({}).lean(),
    Payment.find({}).lean(),
    Quotation.find({}).lean(),
    ConfigRule.findOne({ key: 'global' }).lean(),
    quant.getQuantHealth(),
    isLlmActive(),
  ]);

  const invMap = Object.fromEntries(inventories.map((i) => [i.materialId, i]));
  const lowStock = materials.filter((m) => {
    const inv = invMap[m.materialId] || { onHand: 0, reserved: 0 };
    return inv.onHand - inv.reserved <= m.reorderPoint;
  });
  const delayedTasks = tasks.filter((t) => t.status === 'delayed' || t.status === 'blocked');
  const openOrders = orders.filter((o) => o.status !== 'completed' && o.status !== 'rejected');
  const anomalyRes = await quant.detectAnomalies({
    payments,
    quotations,
    quoteOutlierMultiplier: cfg?.quoteOutlierMultiplier || 1.45,
  });

  res.json({
    kpis: {
      openOrders: openOrders.length,
      shortages: lowStock.length,
      pendingApprovals: approvals.length,
      delayedTasks: delayedTasks.length,
      anomalyAlerts: (anomalyRes.paymentFlags?.length || 0) + (anomalyRes.quoteFlags?.length || 0),
    },
    llmActive,
    geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    quantHealth,
    agentStates: getAgentStates(),
    config: cfg,
    budgets,
  });
});

// ---------------- ORDERS ----------------
router.get('/orders', requireAuth, requirePermission('orders:read'), async (req, res) => {
  const [orders, products, passports, recs, deliveries, logs, checkpoints] = await Promise.all([
    Order.find({}).sort({ createdAt: -1 }).lean(),
    Product.find({}).lean(),
    DecisionPassport.find({}).lean(),
    PurchaseRecommendation.find({}).lean(),
    Delivery.find({}).lean(),
    AgentLog.find({}).sort({ timestamp: 1 }).lean(),
    WorkflowCheckpoint.find({}).lean(),
  ]);
  const prodMap = Object.fromEntries(products.map((p) => [p.productId, p]));
  const passMap = Object.fromEntries(passports.map((p) => [p.orderId, p]));
  const chkMap = Object.fromEntries(checkpoints.map((c) => [c.orderId, c]));
  res.json(
    orders.map((o) => ({
      ...o,
      productName: prodMap[o.productId]?.name || o.productId,
      passport: passMap[o.orderId] || null,
      recommendations: recs.filter((r) => r.orderId === o.orderId),
      deliveries: deliveries.filter((d) => d.orderId === o.orderId),
      logs: logs.filter((l) => l.orderId === o.orderId),
      checkpoint: chkMap[o.orderId] || null,
    }))
  );
});

router.post('/orders', requireAuth, requirePermission('orders:create'), async (req, res) => {
  const schema = z.object({
    customer: z.string().trim().min(2, 'Customer / Exporter company name is required'),
    exporterId: z.string().trim().optional().default(''),
    transporterName: z.string().trim().optional().default(''),
    productId: z.string().trim().min(1, 'Product is required'),
    quantity: z.coerce.number().int().positive('Quantity must be a positive whole number'),
    dueDate: z.string().min(1, 'Due date is required'),
    deliveryLocation: z.string().trim().min(2, 'Delivery city/location is required').default('Bengaluru'),
    priority: z.enum(['standard', 'urgent', 'critical']).optional().default('standard'),
    notes: z.string().optional().default(''),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });
  }

  const { customer, exporterId, transporterName, productId, quantity, dueDate, deliveryLocation, priority, notes } = parsed.data;
  const due = new Date(dueDate);
  if (Number.isNaN(due.getTime()) || due.getTime() <= Date.now()) {
    return res.status(400).json({ error: 'Due date must be a valid future date (VR-1).' });
  }

  const product = await Product.findOne({ productId }).lean();
  if (!product) {
    return res.status(400).json({ error: `Selected product "${productId}" does not exist.` });
  }

  let orderId;
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = `ORD-${new Date().getFullYear()}-${String(Math.floor(1000 + Math.random() * 9000))}`;
    if (!(await Order.exists({ orderId: candidate }))) {
      orderId = candidate;
      break;
    }
  }
  if (!orderId) orderId = `ORD-${new Date().getFullYear()}-${Date.now().toString().slice(-5)}`;
  await Order.create({ orderId, customer, exporterId, transporterName, productId, quantity, dueDate: due, deliveryLocation, priority, notes, status: 'received' });

  // Auto-persist manually typed company into Exporters registry if new
  const knownExporter = await Exporter.findOne({ companyName: new RegExp(`^${customer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).lean();
  if (!knownExporter) {
    await Exporter.create({
      exporterId: `EXP-${customer.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)}-${Math.floor(10 + Math.random() * 89)}`,
      companyName: customer,
      city: deliveryLocation,
      country: 'India',
    }).catch(() => {});
  }

  const result = await runOrderPipeline(orderId);
  res.status(201).json(result);
});

router.post('/orders/:id/replan', requireAuth, requirePermission('orders:create'), async (req, res) => {
  try {
    const result = await replanOrder(req.params.id, { ...(req.body || {}), user: req.user });
    res.json(result);
  } catch (err) {
    res.status(err.message?.includes('not found') ? 404 : 400).json({ error: err.message || 'Replan failed.' });
  }
});

// ---------------- PRODUCTS & BOM (USER ENTRY) ----------------
router.get('/products', requireAuth, async (req, res) => {
  const [products, boms, materials] = await Promise.all([
    Product.find({}).lean(),
    BOM.find({}).lean(),
    Material.find({}).lean(),
  ]);
  const matMap = Object.fromEntries(materials.map((m) => [m.materialId, m]));
  res.json(
    products.map((p) => ({
      ...p,
      bom: boms
        .filter((b) => b.productId === p.productId)
        .map((b) => ({ ...b, materialName: matMap[b.materialId]?.name || b.materialId })),
    }))
  );
});

router.post('/products', requireAuth, requirePermission('inventory:write'), async (req, res) => {
  const { name, sku, unitCost, sellingPrice, category, bom } = req.body || {};
  if (!name || !sku || !Array.isArray(bom) || bom.length === 0) {
    return res.status(400).json({ error: 'Product name, SKU, and at least one BOM material are required.' });
  }
  const productId = `PROD-${sku.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)}-${Math.floor(10 + Math.random() * 89)}`;
  const product = await Product.create({
    productId,
    name,
    sku,
    unitCost: Number(unitCost) || 1000,
    sellingPrice: Number(sellingPrice) || 1600,
    category: category || 'Custom',
  });
  await BOM.insertMany(bom.map((b) => ({ productId, materialId: b.materialId, quantityPerUnit: Number(b.quantityPerUnit) || 1 })));
  if (isRelateInitialized()) await syncGraphEntity('product', product.productId);
  res.status(201).json(product);
});

// ---------------- INVENTORY & MATERIALS (USER ENTRY) ----------------
router.get('/inventory', requireAuth, requirePermission('inventory:read'), async (req, res) => {
  const [materials, inventories] = await Promise.all([Material.find({}).lean(), Inventory.find({}).lean()]);
  const invMap = Object.fromEntries(inventories.map((i) => [i.materialId, i]));
  res.json(
    materials.map((m) => {
      const inv = invMap[m.materialId] || { onHand: 0, reserved: 0, location: 'WH-A1' };
      const available = inv.onHand - inv.reserved;
      return {
        ...m,
        onHand: inv.onHand,
        reserved: inv.reserved,
        available,
        location: inv.location,
        belowReorder: available <= m.reorderPoint,
      };
    })
  );
});

router.post('/materials', requireAuth, requirePermission('inventory:write'), async (req, res) => {
  const { name, unit, safetyStock, reorderPoint, standardCost, onHand, location } = req.body || {};
  if (!name || Number(onHand) < 0) return res.status(400).json({ error: 'Valid material name and non-negative stock required.' });
  const materialId = `MAT-${name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)}-${Math.floor(10 + Math.random() * 89)}`;
  const mat = await Material.create({
    materialId,
    name,
    unit: unit || 'pcs',
    safetyStock: Number(safetyStock) || 100,
    reorderPoint: Number(reorderPoint) || 250,
    standardCost: Number(standardCost) || 50,
  });
  await Inventory.create({ materialId, onHand: Number(onHand) || 0, reserved: 0, location: location || 'WH-A1' });
  if (isRelateInitialized()) await syncGraphEntity('material', materialId);
  await recordAgentLog({
    agent: 'Inventory',
    action: 'MATERIAL_ADDED_BY_USER',
    inputSummary: `${req.user.name} added ${name}`,
    outputSummary: `Initial stock: ${onHand} ${mat.unit}`,
    status: 'info',
  });
  res.status(201).json(mat);
});

router.patch('/inventory/:materialId', requireAuth, requirePermission('inventory:write'), async (req, res) => {
  const { onHand, reorderPoint } = req.body || {};
  if (onHand !== undefined && Number(onHand) >= 0) {
    await Inventory.updateOne({ materialId: req.params.materialId }, { onHand: Number(onHand) });
  }
  if (reorderPoint !== undefined && Number(reorderPoint) >= 0) {
    await Material.updateOne({ materialId: req.params.materialId }, { reorderPoint: Number(reorderPoint) });
  }
  if (isRelateInitialized()) await syncGraphEntity('material', req.params.materialId);
  res.json({ updated: true });
});

// ---------------- VENDORS & QUOTATIONS (USER ENTRY) ----------------
router.get('/vendors', requireAuth, requirePermission('vendors:read'), async (req, res) => {
  const [vendors, quotes, materials, cfg] = await Promise.all([
    Vendor.find({}).lean(),
    Quotation.find({}).lean(),
    Material.find({}).lean(),
    ConfigRule.findOne({ key: 'global' }).lean(),
  ]);
  const matMap = Object.fromEntries(materials.map((m) => [m.materialId, m.name]));
  res.json({
    vendors: vendors.map((v) => ({
      ...v,
      quotations: quotes
        .filter((q) => q.vendorId === v.vendorId)
        .map((q) => ({ ...q, materialName: matMap[q.materialId] || q.materialId })),
    })),
    weights: cfg?.procurementWeights,
    weightHistory: cfg?.weightHistory || [],
  });
});

router.post('/vendors', requireAuth, requirePermission('vendors:write'), async (req, res) => {
  const schema = z.object({
    name: z.string().trim().min(2),
    reliability: z.coerce.number().min(0.1).max(1),
    quality: z.coerce.number().min(0.1).max(1),
    location: z.string().trim().min(2),
    distanceKm: z.coerce.number().positive(),
    isPreferred: z.boolean().optional().default(false),
    notes: z.string().optional().default(''),
    // Optional immediate quotation on vendor creation
    materialId: z.string().optional(),
    materialName: z.string().trim().optional(),
    unitPrice: z.coerce.number().positive().optional(),
    moq: z.coerce.number().int().positive().optional(),
    leadTimeDays: z.coerce.number().int().positive().optional(),
    capacity: z.coerce.number().int().positive().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });

  const d = parsed.data;
  const vendorId = `VND-${d.name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)}-${Math.floor(10 + Math.random() * 89)}`;
  const vendor = await Vendor.create({
    vendorId,
    name: d.name,
    reliability: d.reliability,
    quality: d.quality,
    location: d.location,
    distanceKm: d.distanceKm,
    isPreferred: d.isPreferred,
    notes: d.notes,
  });

  let targetMatId = d.materialId;
  if (!targetMatId && d.materialName) {
    const existingMat = await Material.findOne({ name: new RegExp(`^${d.materialName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).lean();
    if (existingMat) {
      targetMatId = existingMat.materialId;
    } else {
      targetMatId = `MAT-${d.materialName.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)}-${Math.floor(10 + Math.random() * 89)}`;
      await Material.create({ materialId: targetMatId, name: d.materialName, unit: 'pcs', safetyStock: 100, reorderPoint: 200, standardCost: d.unitPrice || 50 });
      await Inventory.create({ materialId: targetMatId, onHand: 0, reserved: 0, location: 'WH-A1' });
    }
  }

  if (targetMatId && d.unitPrice) {
    await Quotation.create({
      quoteId: `QT-${Date.now()}-${Math.floor(10 + Math.random() * 89)}`,
      vendorId,
      materialId: targetMatId,
      unitPrice: d.unitPrice,
      moq: d.moq || 100,
      leadTimeDays: d.leadTimeDays || 3,
      capacity: d.capacity || 3000,
    });
  }

  await recordAgentLog({
    agent: 'Procurement',
    action: 'SUPPLIER_CREATED_BY_USER',
    inputSummary: `${req.user.name} (${req.user.role}) registered ${d.name}`,
    outputSummary: `Reliability ${Math.round(d.reliability * 100)}%, ${d.location} (${d.distanceKm} km)`,
    status: 'info',
  });
  if (isRelateInitialized()) {
    if (targetMatId) await syncGraphEntity('material', targetMatId);
    await syncGraphEntity('vendor', vendorId);
  }
  res.status(201).json(vendor);
});

router.post('/quotations', requireAuth, requirePermission('quotes:write'), async (req, res) => {
  const schema = z.object({
    vendorId: z.string().optional().default(''),
    vendorName: z.string().trim().optional().default(''),
    materialId: z.string().min(1),
    unitPrice: z.coerce.number().positive(),
    moq: z.coerce.number().int().positive(),
    leadTimeDays: z.coerce.number().int().positive(),
    capacity: z.coerce.number().int().positive(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join('; ') });

  const d = parsed.data;
  let targetVendorId = d.vendorId;
  if (!targetVendorId && d.vendorName) {
    const existingV = await Vendor.findOne({ name: new RegExp(`^${d.vendorName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).lean();
    if (existingV) {
      targetVendorId = existingV.vendorId;
    } else {
      targetVendorId = `VND-${d.vendorName.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)}-${Math.floor(10 + Math.random() * 89)}`;
      await Vendor.create({
        vendorId: targetVendorId,
        name: d.vendorName,
        reliability: 0.9,
        quality: 0.9,
        location: 'Chennai',
        distanceKm: 120,
      });
    }
  }
  if (!targetVendorId) return res.status(400).json({ error: 'Supplier company name or vendor is required.' });

  const quote = await Quotation.findOneAndUpdate(
    { vendorId: targetVendorId, materialId: d.materialId },
    {
      quoteId: `QT-${Date.now()}-${Math.floor(10 + Math.random() * 89)}`,
      vendorId: targetVendorId,
      materialId: d.materialId,
      unitPrice: d.unitPrice,
      moq: d.moq,
      leadTimeDays: d.leadTimeDays,
      capacity: d.capacity,
      isMissingQuote: false,
    },
    { upsert: true, new: true }
  );
  await recordAgentLog({
    agent: 'Procurement',
    action: 'QUOTATION_ADDED_BY_USER',
    inputSummary: `${d.vendorName || targetVendorId} -> ${d.materialId}`,
    outputSummary: `₹${d.unitPrice}/unit, MOQ ${d.moq}, Lead ${d.leadTimeDays}d, Cap ${d.capacity}`,
    status: 'info',
  });
  if (isRelateInitialized()) await syncGraphEntity('vendor', targetVendorId);
  res.status(201).json(quote);
});

// ---------------- VEHICLES & TRANSPORTERS (USER ENTRY) ----------------
router.get('/vehicles', requireAuth, requirePermission('vehicles:read'), async (req, res) => {
  const [vehicles, deliveries] = await Promise.all([Vehicle.find({}).lean(), Delivery.find({}).lean()]);
  res.json({ vehicles, deliveries });
});

router.post('/vehicles', requireAuth, requirePermission('vehicles:write'), async (req, res) => {
  const { name, transporterName, plateNumber, type, capacityUnits, costPerKm, baseLocation } = req.body || {};
  if (!name || Number(capacityUnits) <= 0) return res.status(400).json({ error: 'Vehicle name and positive capacity required.' });
  const vehicleId = `VEH-${Math.floor(100 + Math.random() * 899)}-${Date.now().toString().slice(-3)}`;
  const vehicle = await Vehicle.create({
    vehicleId,
    name: String(name).trim(),
    transporterName: String(transporterName || 'Independent Transporter').trim(),
    plateNumber: String(plateNumber || '').trim(),
    type: type || 'Medium Truck',
    capacityUnits: Number(capacityUnits),
    costPerKm: Number(costPerKm) || 32,
    available: true,
    baseLocation: String(baseLocation || 'Chennai Hub').trim(),
  });
  await recordAgentLog({
    agent: 'Transport',
    action: 'TRANSPORTER_VEHICLE_ADDED',
    inputSummary: `${req.user.name} added ${vehicle.name} (${vehicle.transporterName})`,
    outputSummary: `Hub: ${vehicle.baseLocation}, Cap: ${vehicle.capacityUnits}, ₹${vehicle.costPerKm}/km`,
    status: 'info',
  });
  if (isRelateInitialized()) await syncGraphEntity('vehicle', vehicle.vehicleId);
  res.status(201).json(vehicle);
});

// ---------------- TAMIL NADU / INDIA ROUTE OPTIMIZER MAP API ----------------
router.get('/routes/optimize', requireAuth, async (req, res) => {
  const fromCity = String(req.query.from || 'Chennai').trim();
  const toCity = String(req.query.to || 'Bengaluru').trim();
  const preferredTransporter = String(req.query.transporter || '').trim();
  const vehicles = await Vehicle.find({}).lean();
  const result = await computeIndianRouteOptions({ fromCity, toCity, vehicles, preferredTransporter });
  res.json(result);
});

// ---------------- FINANCE & PAYMENTS (USER ENTRY) ----------------
router.get('/finance', requireAuth, requirePermission('finance:read'), async (req, res) => {
  const [budgets, payments, quotations, vendors, cfg] = await Promise.all([
    Budget.find({}).lean(),
    Payment.find({}).sort({ dueDate: -1 }).lean(),
    Quotation.find({}).lean(),
    Vendor.find({}).lean(),
    ConfigRule.findOne({ key: 'global' }).lean(),
  ]);
  const vMap = Object.fromEntries(vendors.map((v) => [v.vendorId, v.name]));
  const anomalyRes = await quant.detectAnomalies({
    payments,
    quotations,
    quoteOutlierMultiplier: cfg?.quoteOutlierMultiplier || 1.45,
  });
  res.json({
    budgets,
    payments: payments.map((p) => ({ ...p, vendorName: p.companyName || vMap[p.vendorId] || p.vendorId })),
    anomalies: anomalyRes,
  });
});

router.post('/payments', requireAuth, requirePermission('finance:write'), async (req, res) => {
  const { vendorId, companyName, invoiceNo, amount, dueDate, department } = req.body || {};
  const cleanCompany = String(companyName || '').trim();
  let resolvedVendorId = String(vendorId || '').trim();
  let resolvedName = cleanCompany;

  if (!resolvedVendorId && cleanCompany) {
    const match = await Vendor.findOne({ name: new RegExp(`^${cleanCompany.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).lean();
    resolvedVendorId = match ? match.vendorId : `CMP-${cleanCompany.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)}-${Math.floor(10 + Math.random() * 89)}`;
  } else if (resolvedVendorId && !resolvedName) {
    const match = await Vendor.findOne({ vendorId: resolvedVendorId }).lean();
    resolvedName = match?.name || resolvedVendorId;
  }

  if (!resolvedVendorId || !invoiceNo || Number(amount) <= 0) {
    return res.status(400).json({ error: 'Company / Vendor, invoice number, and positive amount are required.' });
  }
  const payment = await Payment.create({
    paymentId: `PAY-${Date.now()}-${Math.floor(10 + Math.random() * 89)}`,
    vendorId: resolvedVendorId,
    companyName: resolvedName,
    invoiceNo: String(invoiceNo).trim(),
    amount: Number(amount),
    dueDate: new Date(dueDate || Date.now() + 7 * 86400000),
    status: 'pending',
    department: department || 'Procurement',
  });
  if (isRelateInitialized()) await syncGraphEntity('payment', payment.paymentId);
  res.status(201).json(payment);
});

// ---------------- TASKS & OPERATIONS ----------------
router.get('/tasks', requireAuth, async (req, res) => {
  const tasks = await WorkflowTask.find({}).sort({ dueDate: 1 }).lean();
  res.json(tasks);
});

router.patch('/tasks/:taskId', requireAuth, requirePermission('ops:write'), async (req, res) => {
  const { status, delayDays } = req.body || {};
  const task = await WorkflowTask.findOneAndUpdate(
    { taskId: req.params.taskId },
    { ...(status ? { status } : {}), ...(delayDays !== undefined ? { delayDays: Number(delayDays) } : {}) },
    { new: true }
  );
  if (!task) return res.status(404).json({ error: 'Task not found' });
  if (isRelateInitialized()) await syncGraphEntity('task', task.taskId);
  res.json(task);
});

// ---------------- APPROVALS & PASSPORTS ----------------
router.get('/approvals', requireAuth, async (req, res) => {
  const [approvals, passports, orders, vendors] = await Promise.all([
    Approval.find({}).sort({ createdAt: -1 }).lean(),
    DecisionPassport.find({}).lean(),
    Order.find({}).lean(),
    Vendor.find({}).lean(),
  ]);
  const passMap = Object.fromEntries(passports.map((p) => [p.passportId, p]));
  const ordMap = Object.fromEntries(orders.map((o) => [o.orderId, o]));
  const vMap = Object.fromEntries(vendors.map((v) => [v.vendorId, v.name]));
  res.json(
    approvals.map((a) => ({
      ...a,
      vendorName: vMap[a.recommendedVendorId] || a.recommendedVendorId,
      order: ordMap[a.orderId] || null,
      passport: passMap[a.passportId] || null,
    }))
  );
});

router.post('/approvals/:id/decide', requireAuth, requirePermission('approvals:decide'), async (req, res) => {
  const { action, vendorId, quantity, comment } = req.body || {};
  if (!['approve', 'reject', 'modify'].includes(action)) {
    return res.status(400).json({ error: 'Action must be approve, reject, or modify.' });
  }
  try {
    const result = await handleApprovalDecision(req.params.id, { action, vendorId, quantity, comment, user: req.user });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/passports/:orderId', requireAuth, requirePermission('passports:read'), async (req, res) => {
  const passport = await DecisionPassport.findOne({ orderId: req.params.orderId }).lean();
  if (!passport) return res.status(404).json({ error: 'Decision Passport not found.' });
  res.json(passport);
});

// ---------------- KNOWLEDGE GRAPH & RIPPLE IMPACT ----------------
router.get('/graph/health', requireAuth, requirePermission('graph:read'), async (req, res) => {
  const [health, outbox] = await Promise.all([getRelateHealth(), getGraphSyncStatus()]);
  res.status(health.status === 'ok' ? 200 : 503).json({ ...health, outbox });
});

const entityIdParamSchema = z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9_.:-]+$/, 'Invalid entity identifier');

router.get('/graph/overview', requireAuth, requirePermission('graph:read'), async (req, res) => {
  if (!isRelateInitialized()) return res.status(503).json({ error: 'Relate graph store is not initialized.' });
  const [overview, outbox] = await Promise.all([getGraphOverview(), getGraphSyncStatus()]);
  res.json({ ...overview, outbox });
});

router.get('/graph/orders/:orderId', requireAuth, requirePermission('graph:read'), async (req, res) => {
  if (!isRelateInitialized()) return res.status(503).json({ error: 'Relate graph store is not initialized.' });
  const parsed = entityIdParamSchema.safeParse(req.params.orderId);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid orderId' });
  const ctx = await getOrderGraphContext(parsed.data);
  if (!ctx) return res.status(404).json({ error: `Order ${parsed.data} not found in graph.` });
  res.json(ctx);
});

router.get('/graph/orders/:orderId/lineage', requireAuth, requirePermission('graph:read'), async (req, res) => {
  if (!isRelateInitialized()) return res.status(503).json({ error: 'Relate graph store is not initialized.' });
  const parsed = entityIdParamSchema.safeParse(req.params.orderId);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid orderId' });
  const limit = clampLimit(req.query.limit, 25, 100);
  const lineage = await getDecisionLineageContext(parsed.data, limit);
  res.json(lineage);
});

router.get('/graph/vendors/:vendorId', requireAuth, requirePermission('graph:read'), async (req, res) => {
  if (!isRelateInitialized()) return res.status(503).json({ error: 'Relate graph store is not initialized.' });
  const parsed = entityIdParamSchema.safeParse(req.params.vendorId);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid vendorId' });
  const limit = clampLimit(req.query.limit, 25, 100);
  const ctx = await getVendorDependencyContext(parsed.data, limit);
  if (!ctx) return res.status(404).json({ error: `Vendor ${parsed.data} not found in graph.` });
  res.json(ctx);
});

router.get('/graph/materials/:materialId', requireAuth, requirePermission('graph:read'), async (req, res) => {
  if (!isRelateInitialized()) return res.status(503).json({ error: 'Relate graph store is not initialized.' });
  const parsed = entityIdParamSchema.safeParse(req.params.materialId);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid materialId' });
  const limit = clampLimit(req.query.limit, 25, 100);
  const ctx = await getMaterialDependencyContext(parsed.data, '', limit);
  if (!ctx) return res.status(404).json({ error: `Material ${parsed.data} not found in graph.` });
  res.json(ctx);
});

router.get('/graph/vehicles/:vehicleId', requireAuth, requirePermission('graph:read'), async (req, res) => {
  if (!isRelateInitialized()) return res.status(503).json({ error: 'Relate graph store is not initialized.' });
  const parsed = entityIdParamSchema.safeParse(req.params.vehicleId);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid vehicleId' });
  const limit = clampLimit(req.query.limit, 25, 100);
  const ctx = await getVehicleCommitmentContext(parsed.data, limit);
  if (!ctx) return res.status(404).json({ error: `Vehicle ${parsed.data} not found in graph.` });
  res.json(ctx);
});

router.get('/graph/workflows/:orderId', requireAuth, requirePermission('graph:read'), async (req, res) => {
  if (!isRelateInitialized()) return res.status(503).json({ error: 'Relate graph store is not initialized.' });
  const parsed = entityIdParamSchema.safeParse(req.params.orderId);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid orderId' });
  const limit = clampLimit(req.query.limit, 50, 100);
  const ctx = await getWorkflowDependencyContext(parsed.data, limit);
  res.json(ctx);
});

router.get('/graph', requireAuth, requirePermission('graph:read'), async (req, res) => {
  const graphQuerySchema = z.object({
    triggerType: z.enum(['order', 'vendor', 'material', 'vehicle', 'task']).default('order'),
    triggerId: z.string().trim().min(1).max(80).default('ORD-2026-001'),
    delayDays: z.coerce.number().min(0).max(60).default(0),
    limit: z.coerce.number().int().min(1).max(100).default(40),
  });
  const parsedGraph = graphQuerySchema.safeParse(req.query);
  if (!parsedGraph.success) {
    return res.status(400).json({ error: parsedGraph.error.issues.map((i) => i.message).join('; ') });
  }
  const { triggerType, triggerId, delayDays, limit } = parsedGraph.data;
  let ripple = isRelateInitialized()
    ? await getRippleImpactFromGraph({ triggerType, triggerId, delayDays, limit }).catch(() => null)
    : null;
  if (!ripple || !ripple.nodes?.length) {
  
    const snapshot = await buildGraphSnapshot();
    const fallback = await quant.analyzeRipple({ triggerType, triggerId, delayDays, snapshot });
    ripple = { source: 'quant-networkx-fallback', ...fallback };
  }





  let narration = '';
  if (ripple.impacts?.length) {
    const llmNarration = await callGeminiAgent({
      agentName: 'Operations',
      roleDescription: 'Narrates cross-department graph ripple impact strictly from computed graph metrics.',
      trustedFacts: { origin: ripple.origin, delayDays, topImpacts: ripple.impacts.slice(0, 5) },
      fallbackFn: () => ({
        status: 'warning',
        findings: ripple.impacts.slice(0, 3).map((i) => `${i.label} (${i.severityBand}, score ${i.severityScore})`),
        recommendation: `Impact originates at ${ripple.origin} and cascades across ${ripple.impacts.length} connected enterprise nodes.`,
        confidence: 0.9,
      }),
    });
    narration = llmNarration.recommendation;
  }

  res.json({ ...ripple, narration });
});

// ---------------- FORECASTS & CONFIG ----------------
router.get('/forecasts/:productId', requireAuth, requirePermission('forecasts:read'), async (req, res) => {
  const history = await DemandHistory.find({ productId: req.params.productId }).sort({ date: 1 }).lean();
  const resFc = await quant.forecastDemand(req.params.productId, history);
  res.json(resFc);
});

router.put('/config/weights', requireAuth, requirePermission('weights:write'), async (req, res) => {
  const { price, leadTime, reliability, quality, availability } = req.body || {};
  const sum = Number(price) + Number(leadTime) + Number(reliability) + Number(quality) + Number(availability);
  if (Math.abs(sum - 1) > 0.05) {
    return res.status(400).json({ error: `Weights must sum to ~1.0 (currently ${sum.toFixed(2)}).` });
  }
  const cfg = await ConfigRule.findOne({ key: 'global' });
  const before = { ...cfg.procurementWeights.toObject() };
  cfg.procurementWeights = {
    price: Number(price),
    leadTime: Number(leadTime),
    reliability: Number(reliability),
    quality: Number(quality),
    availability: Number(availability),
  };
  cfg.weightHistory.push({
    timestamp: new Date(),
    reason: `Manual weight adjustment by ${req.user.name} (${req.user.role})`,
    before,
    after: { ...cfg.procurementWeights.toObject() },
  });
  await cfg.save();
  res.json(cfg);
});

// ---------------- AUDIT LOGS ----------------
router.get('/logs', requireAuth, requirePermission('logs:read'), async (req, res) => {
  const filter = {};
  if (req.query.agent && req.query.agent !== 'ALL') filter.agent = req.query.agent;
  if (req.query.orderId && req.query.orderId !== 'ALL') filter.orderId = req.query.orderId;
  if (req.query.status && req.query.status !== 'ALL') filter.status = req.query.status;
  const logs = await AgentLog.find(filter).sort({ timestamp: -1 }).limit(200).lean();
  res.json(logs);
});

// ---------------- NATURAL LANGUAGE COMMAND BAR (F12) ----------------
router.post('/chat', requireAuth, requirePermission('chat:use'), async (req, res) => {
  const { query } = req.body || {};
  if (!query || !String(query).trim()) return res.status(400).json({ error: 'Query cannot be empty.' });

  const toolsMap = {
    get_inventory_summary: async () => {
      const [materials, invs] = await Promise.all([Material.find({}).lean(), Inventory.find({}).lean()]);
      const invMap = Object.fromEntries(invs.map((i) => [i.materialId, i]));
      const lowStock = materials
        .map((m) => {
          const inv = invMap[m.materialId] || { onHand: 0, reserved: 0 };
          return { materialId: m.materialId, name: m.name, available: inv.onHand - inv.reserved, reorderPoint: m.reorderPoint };
        })
        .filter((m) => m.available <= m.reorderPoint);
      return { totalMaterials: materials.length, lowStock };
    },
    get_at_risk_orders: async () => {
      const orders = await Order.find({ status: { $in: ['awaiting_approval', 'delayed', 'sourcing'] } }).lean();
      return { orders: orders.map((o) => ({ orderId: o.orderId, customer: o.customer, status: o.status, riskScore: o.riskScore, blockingConstraint: o.blockingConstraint })) };
    },
    get_pending_approvals: async () => {
      const approvals = await Approval.find({ status: 'pending' }).lean();
      return { approvals };
    },
    get_vendor_comparison: async ({ vendorQuery = '' }) => {
      const passports = await DecisionPassport.find({}).sort({ createdAt: -1 }).lean();
      const target =
        passports.find((p) => vendorQuery && p.selectedSummary.toLowerCase().includes(vendorQuery.toLowerCase())) ||
        passports[0];
      if (!target) return { summary: 'No decision passports available yet.' };
      return {
        orderId: target.orderId,
        selectedSummary: target.selectedSummary,
        tradeoffSummary: target.tradeoffSummary,
        factors: target.factors,
        alternatives: target.alternatives,
        rulesTriggered: target.rulesTriggered,
        summary: `${target.selectedSummary}. Trade-off: ${target.tradeoffSummary} Rules: ${target.rulesTriggered.join(', ')}.`,
      };
    },
    get_impact_analysis: async ({ orderId = 'ORD-2026-001' }) => {
      let ripple = isRelateInitialized()
        ? await getRippleImpactFromGraph({ triggerType: 'order', triggerId: orderId, delayDays: 0, limit: 25 }).catch(() => null)
        : null;
      if (!ripple || !ripple.nodes?.length) {
      



        ripple = await quant.analyzeRipple({ triggerType: 'order', triggerId: orderId, delayDays: 0, snapshot });
      }
      const lineage = isRelateInitialized() ? await getDecisionLineageContext(orderId, 10).catch(() => null) : null;

      return {
        origin: ripple.origin,
        source: ripple.source || 'quant',

        impacts: ripple.impacts?.slice(0, 6),
        decisionLineage: lineage ? { excludedVendors: lineage.excludedVendors, approvals: lineage.approvals } : null,


        summary: `${ripple.impacts?.length || 0} enterprise nodes connected to ${ripple.origin}; top impact: ${ripple.impacts?.[0]?.label || 'None'} (severity ${ripple.impacts?.[0]?.severityScore || 0}).`,
      };
    },
    stage_approval_confirmation: async ({ vendorName, action }) => {
      const pending = await Approval.findOne({ status: 'pending' }).lean();
      if (!pending) return { pendingFound: false, message: 'No pending approvals found.' };
      return {
        pendingFound: true,
        approvalId: pending.approvalId,
        orderId: pending.orderId,
        vendorName: pending.recommendedVendorId || vendorName,
        estimatedCost: pending.estimatedCost,
        action,
      };
    },
  };

  const reply = await runNaturalLanguageAssistant({ query: String(query), toolsMap });
  res.json(reply);
});

// ---------------- ADMIN & DEMO CHAOS CONTROLS ----------------
router.post('/admin/reset', requireAuth, requirePermission('admin:reset'), async (req, res) => {
  const stats = await resetAndSeedDatabase();
  const graphStats = isRelateInitialized() ? await rebuildGraphFromMongo() : null;
  const [deliveries, vendors] = await Promise.all([DeliveryHistory.find({}).lean(), Vendor.find({}).lean()]);
  const trainMetrics = await quant.trainDelayModel(deliveries, vendors);
  await recordAgentLog({
    agent: 'System',
    action: 'DATABASE_RESET_AND_RESEED',
    inputSummary: `Triggered by ${req.user.name}`,
    outputSummary: `Seeded ${stats.orders} orders, ${stats.vendors} vendors, ${stats.deliveryHistory} deliveries. Graph nodes rebuilt: ${graphStats ? `${graphStats.orders} orders/${graphStats.vendors} vendors` : 'N/A'}. RF AUC: ${trainMetrics?.auc || 'N/A'}.`,
    status: 'info',
  });
  res.json({ stats, graphStats, trainMetrics });
});

router.post('/admin/graph/rebuild', requireAuth, requirePermission('admin:reset'), async (req, res) => {
  if (!isRelateInitialized()) return res.status(503).json({ error: 'Relate graph store is not initialized.' });
  const graphStats = await rebuildGraphFromMongo();
  await recordAgentLog({
    agent: 'System',
    action: 'GRAPH_REBUILT_FROM_MONGODB',
    inputSummary: `Triggered by ${req.user.name}`,
    outputSummary: `Rebuilt Relate graph: ${graphStats.orders} orders, ${graphStats.vendors} vendors, ${graphStats.materials} materials.`,
    status: 'info',
  });
  res.json({ rebuilt: true, graphStats });
});

router.post('/admin/inject-delay', requireAuth, requirePermission('admin:chaos'), async (req, res) => {
  const { vendorId = 'VND-APEX', delayDays = 3 } = req.body || {};
  const vendor = await Vendor.findOneAndUpdate(
    { vendorId },
    { injectedDelayDays: Number(delayDays) },
    { new: true }
  );
  if (!vendor) return res.status(404).json({ error: 'Vendor not found' });

  await WorkflowTask.updateMany({ orderId: 'ORD-2026-001' }, { status: 'delayed', delayDays: Number(delayDays) });
  await Order.updateOne({ orderId: 'ORD-2026-001' }, { riskScore: 92 });
  if (isRelateInitialized()) {
    await Promise.all([syncGraphEntity('vendor', vendorId), syncGraphEntity('order', 'ORD-2026-001')]);
  }
  let ripple = isRelateInitialized()
    ? await getRippleImpactFromGraph({ triggerType: 'vendor', triggerId: vendorId, delayDays: Number(delayDays), limit: 35 }).catch(() => null)
    : null;
  if (!ripple || !ripple.nodes?.length) {
  
    const snapshot = await buildGraphSnapshot();
    ripple = await quant.analyzeRipple({
      triggerType: 'vendor',
      triggerId: vendorId,
      delayDays: Number(delayDays),
      snapshot,
    });
  }

  await recordAgentLog({
    orderId: 'ORD-2026-001',
    agent: 'Operations',
    action: 'SUPPLIER_DELAY_INJECTED',
    mode: 'deterministic',
    inputSummary: `${vendor.name} delayed by ${delayDays} days`,
    outputSummary: `Ripple traversal flagged ${ripple.impacts?.length || 0} impacted nodes across Inventory, Production, Transport & Finance.`,
    status: 'warning',
    durationMs: 28,
  });

  res.json({ vendor, ripple });
});

router.post('/admin/toggle-llm', requireAuth, requirePermission('admin:toggle_llm'), async (req, res) => {
  const cfg = await ConfigRule.findOne({ key: 'global' });
  cfg.llmEnabled = !cfg.llmEnabled;
  await cfg.save();
  const active = await isLlmActive();
  await recordAgentLog({
    agent: 'System',
    action: 'LLM_MODE_TOGGLED',
    mode: active ? 'gemini' : 'rule_fallback',
    inputSummary: `Toggled by ${req.user.name}`,
    outputSummary: active ? 'Gemini 3.5 Flash-Lite active.' : 'Switched to Deterministic Rule-Based Mode (MR-7).',
    status: 'info',
  });
  res.json({ llmEnabled: cfg.llmEnabled, llmActive: active });
});

export default router;
