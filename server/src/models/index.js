import mongoose from 'mongoose';
import { createHybridModel } from '../config/blobStore.js';

const { Schema } = mongoose;

const userSchema = new Schema(
  {
    userId: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true, lowercase: true },
    passwordHash: { type: String, required: true },
    role: {
      type: String,
      required: true,
      enum: ['inventory', 'procurement', 'transport', 'finance', 'operations', 'manager', 'admin'],
    },
    department: { type: String, required: true },
    title: { type: String, required: true },
  },
  { timestamps: true }
);

const productSchema = new Schema(
  {
    productId: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    sku: { type: String, required: true },
    unit: { type: String, default: 'units' },
    unitCost: { type: Number, required: true, min: 0 },
    sellingPrice: { type: Number, required: true, min: 0 },
    category: { type: String, default: 'Furniture' },
  },
  { timestamps: true }
);

const materialSchema = new Schema(
  {
    materialId: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    unit: { type: String, required: true },
    safetyStock: { type: Number, required: true, min: 0 },
    reorderPoint: { type: Number, required: true, min: 0 },
    standardCost: { type: Number, required: true, min: 0 },
    category: { type: String, default: 'Component' },
  },
  { timestamps: true }
);

const bomSchema = new Schema(
  {
    productId: { type: String, required: true, index: true },
    materialId: { type: String, required: true },
    quantityPerUnit: { type: Number, required: true, min: 0.001 },
  },
  { timestamps: true }
);

const inventorySchema = new Schema(
  {
    materialId: { type: String, required: true, unique: true },
    onHand: { type: Number, required: true, min: 0 },
    reserved: { type: Number, required: true, min: 0, default: 0 },
    location: { type: String, default: 'WH-A1' },
  },
  { timestamps: true }
);

const vendorSchema = new Schema(
  {
    vendorId: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    reliability: { type: Number, required: true, min: 0, max: 1 }, // 0..1
    quality: { type: Number, required: true, min: 0, max: 1 }, // 0..1
    location: { type: String, required: true },
    distanceKm: { type: Number, required: true, min: 1 },
    isPreferred: { type: Boolean, default: false },
    injectedDelayDays: { type: Number, default: 0 },
    notes: { type: String, default: '' },
  },
  { timestamps: true }
);

const quotationSchema = new Schema(
  {
    quoteId: { type: String, required: true, unique: true },
    vendorId: { type: String, required: true, index: true },
    materialId: { type: String, required: true, index: true },
    unitPrice: { type: Number, required: true, min: 0.01 },
    moq: { type: Number, required: true, min: 1 },
    leadTimeDays: { type: Number, required: true, min: 1 },
    capacity: { type: Number, required: true, min: 1 },
    isMissingQuote: { type: Boolean, default: false },
  },
  { timestamps: true }
);

const vehicleSchema = new Schema(
  {
    vehicleId: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    transporterName: { type: String, default: 'In-House Fleet' },
    plateNumber: { type: String, default: '' },
    type: { type: String, required: true },
    capacityUnits: { type: Number, required: true, min: 1 },
    costPerKm: { type: Number, required: true, min: 1 },
    available: { type: Boolean, default: true },
    baseLocation: { type: String, default: 'Chennai Hub' },
  },
  { timestamps: true }
);

const exporterSchema = new Schema(
  {
    exporterId: { type: String, required: true, unique: true },
    companyName: { type: String, required: true },
    contactPerson: { type: String, default: '' },
    city: { type: String, required: true },
    country: { type: String, default: 'India' },
    gstNumber: { type: String, default: '' },
    email: { type: String, default: '' },
    notes: { type: String, default: '' },
  },
  { timestamps: true }
);

const budgetSchema = new Schema(
  {
    department: { type: String, required: true, unique: true },
    allocated: { type: Number, required: true, min: 0 },
    spent: { type: Number, required: true, min: 0, default: 0 },
    committed: { type: Number, required: true, min: 0, default: 0 },
  },
  { timestamps: true }
);

const paymentSchema = new Schema(
  {
    paymentId: { type: String, required: true, unique: true },
    vendorId: { type: String, required: true },
    companyName: { type: String, default: '' },
    invoiceNo: { type: String, required: true },
    amount: { type: Number, required: true, min: 0 },
    dueDate: { type: Date, required: true },
    status: {
      type: String,
      enum: ['paid', 'pending', 'overdue', 'flagged'],
      default: 'pending',
    },
    department: { type: String, default: 'Procurement' },
    anomalyReason: { type: String, default: '' },
  },
  { timestamps: true }
);

const orderSchema = new Schema(
  {
    orderId: { type: String, required: true, unique: true },
    customer: { type: String, required: true },
    exporterId: { type: String, default: '' },
    transporterName: { type: String, default: '' },
    productId: { type: String, required: true },
    quantity: { type: Number, required: true, min: 1 },
    dueDate: { type: Date, required: true },
    deliveryLocation: { type: String, default: 'Bengaluru' },
    status: {
      type: String,
      enum: [
        'received',
        'checked',
        'sourcing',
        'planned',
        'awaiting_approval',
        'executing',
        'completed',
        'delayed',
        'rejected',
      ],
      default: 'received',
    },
    riskScore: { type: Number, default: 0 },
    priority: { type: String, enum: ['standard', 'urgent', 'critical'], default: 'standard' },
    notes: { type: String, default: '' },
    excludedVendorIds: { type: [String], default: [] },
    blockingConstraint: { type: String, default: '' },
    llmModeUsed: { type: String, enum: ['gemini', 'rule_fallback'], default: 'gemini' },
    agentStates: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

const purchaseRecommendationSchema = new Schema(
  {
    recId: { type: String, required: true, unique: true },
    orderId: { type: String, required: true, index: true },
    materialId: { type: String, required: true },
    allocations: [
      {
        vendorId: String,
        vendorName: String,
        quantity: Number,
        unitPrice: Number,
        subtotal: Number,
        leadTimeDays: Number,
        score: Number,
        delayProbability: Number,
      },
    ],
    totalQuantity: { type: Number, required: true },
    totalValue: { type: Number, required: true },
    status: {
      type: String,
      enum: ['draft', 'awaiting_approval', 'approved', 'rejected', 'superseded'],
      default: 'draft',
    },
  },
  { timestamps: true }
);

const deliverySchema = new Schema(
  {
    deliveryId: { type: String, required: true, unique: true },
    orderId: { type: String, required: true, index: true },
    recId: { type: String },
    vehicleId: { type: String, required: true },
    vendorId: { type: String, required: true },
    scheduledDays: { type: Number, required: true },
    estimatedCost: { type: Number, required: true },
    missesDueDate: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ['draft', 'scheduled', 'in_transit', 'delayed', 'delivered', 'superseded'],
      default: 'draft',
    },
  },
  { timestamps: true }
);

const workflowTaskSchema = new Schema(
  {
    taskId: { type: String, required: true, unique: true },
    orderId: { type: String, required: true, index: true },
    step: { type: String, required: true },
    department: { type: String, required: true },
    ownerAgent: { type: String, required: true },
    status: {
      type: String,
      enum: ['pending', 'in_progress', 'completed', 'delayed', 'blocked'],
      default: 'pending',
    },
    dueDate: { type: Date, required: true },
    dependsOn: { type: [String], default: [] },
    delayDays: { type: Number, default: 0 },
  },
  { timestamps: true }
);

const workflowCheckpointSchema = new Schema(
  {
    orderId: { type: String, required: true, unique: true },
    currentState: { type: String, required: true },
    sharedState: { type: Schema.Types.Mixed, default: {} },
    history: [
      {
        state: String,
        timestamp: Date,
        note: String,
      },
    ],
  },
  { timestamps: true }
);

const decisionPassportSchema = new Schema(
  {
    passportId: { type: String, required: true, unique: true },
    orderId: { type: String, required: true, index: true },
    riskTier: { type: String, enum: ['low', 'medium', 'high'], required: true },
    autonomyAction: {
      type: String,
      enum: ['auto_executed', 'review_recommended', 'approval_required'],
      required: true,
    },
    selectedVendorId: { type: String },
    selectedSummary: { type: String, required: true },
    reasoning: { type: String, required: true },
    tradeoffSummary: { type: String, default: '' },
    factors: { type: Schema.Types.Mixed, default: [] },
    constraintsApplied: { type: [String], default: [] },
    alternatives: { type: Schema.Types.Mixed, default: [] },
    whatIfScenarios: { type: Schema.Types.Mixed, default: [] },
    mlDrivers: { type: Schema.Types.Mixed, default: [] },
    rulesTriggered: { type: [String], default: [] },
    toolSources: { type: [String], default: [] },
    financeFlags: { type: [String], default: [] },
    totalValue: { type: Number, default: 0 },
    previousPlan: { type: Schema.Types.Mixed, default: null },
    replanHistory: { type: Schema.Types.Mixed, default: [] },
    status: {
      type: String,
      enum: ['active', 'approved', 'rejected', 'modified', 'superseded'],
      default: 'active',
    },
  },
  { timestamps: true }
);

const approvalSchema = new Schema(
  {
    approvalId: { type: String, required: true, unique: true },
    passportId: { type: String, required: true },
    orderId: { type: String, required: true, index: true },
    recId: { type: String },
    title: { type: String, required: true },
    triggerRules: { type: [String], default: [] },
    riskTier: { type: String, enum: ['low', 'medium', 'high'], default: 'high' },
    recommendedVendorId: { type: String },
    recommendedQuantity: { type: Number },
    estimatedCost: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected', 'modified'],
      default: 'pending',
    },
    decidedBy: { type: String, default: null },
    decidedRole: { type: String, default: null },
    decidedAt: { type: Date, default: null },
    comment: { type: String, default: '' },
    modifiedVendorId: { type: String, default: null },
    modifiedQuantity: { type: Number, default: null },
  },
  { timestamps: true }
);

const agentLogSchema = new Schema(
  {
    logId: { type: String, required: true, unique: true },
    timestamp: { type: Date, default: Date.now, index: true },
    orderId: { type: String, default: 'SYSTEM', index: true },
    agent: {
      type: String,
      required: true,
      enum: [
        'Orchestrator',
        'Inventory',
        'Procurement',
        'Transport',
        'Finance',
        'Operations',
        'HumanApproval',
        'System',
      ],
    },
    action: { type: String, required: true },
    mode: { type: String, enum: ['gemini', 'rule_fallback', 'deterministic'], default: 'deterministic' },
    inputSummary: { type: String, default: '' },
    outputSummary: { type: String, default: '' },
    status: { type: String, enum: ['success', 'warning', 'error', 'info'], default: 'success' },
    durationMs: { type: Number, default: 0 },
  },
  { timestamps: false }
);

const demandHistorySchema = new Schema({
  productId: { type: String, required: true, index: true },
  date: { type: Date, required: true },
  quantity: { type: Number, required: true },
});

const deliveryHistorySchema = new Schema({
  vendorId: { type: String, required: true, index: true },
  promisedDays: { type: Number, required: true },
  actualDays: { type: Number, required: true },
  orderSize: { type: Number, required: true },
  distanceKm: { type: Number, required: true },
  seasonIndex: { type: Number, required: true },
  wasLate: { type: Boolean, required: true },
});

const configRuleSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, default: 'global' },
    approvalValueThreshold: { type: Number, default: 100000 },
    quoteOutlierMultiplier: { type: Number, default: 1.45 },
    llmEnabled: { type: Boolean, default: true },
    procurementWeights: {
      price: { type: Number, default: 0.3 },
      leadTime: { type: Number, default: 0.25 },
      reliability: { type: Number, default: 0.25 },
      quality: { type: Number, default: 0.15 },
      availability: { type: Number, default: 0.05 },
    },
    weightHistory: [
      {
        timestamp: Date,
        reason: String,
        before: Schema.Types.Mixed,
        after: Schema.Types.Mixed,
      },
    ],
  },
  { timestamps: true }
);

export const User = createHybridModel('User', mongoose.model('User', userSchema));
export const Product = createHybridModel('Product', mongoose.model('Product', productSchema));
export const Material = createHybridModel('Material', mongoose.model('Material', materialSchema));
export const BOM = createHybridModel('BOM', mongoose.model('BOM', bomSchema));
export const Inventory = createHybridModel('Inventory', mongoose.model('Inventory', inventorySchema));
export const Vendor = createHybridModel('Vendor', mongoose.model('Vendor', vendorSchema));
export const Exporter = createHybridModel('Exporter', mongoose.model('Exporter', exporterSchema));
export const Quotation = createHybridModel('Quotation', mongoose.model('Quotation', quotationSchema));
export const Vehicle = createHybridModel('Vehicle', mongoose.model('Vehicle', vehicleSchema));
export const Budget = createHybridModel('Budget', mongoose.model('Budget', budgetSchema));
export const Payment = createHybridModel('Payment', mongoose.model('Payment', paymentSchema));
export const Order = createHybridModel('Order', mongoose.model('Order', orderSchema));
export const PurchaseRecommendation = createHybridModel('PurchaseRecommendation', mongoose.model('PurchaseRecommendation', purchaseRecommendationSchema));
export const Delivery = createHybridModel('Delivery', mongoose.model('Delivery', deliverySchema));
export const WorkflowTask = createHybridModel('WorkflowTask', mongoose.model('WorkflowTask', workflowTaskSchema));
export const WorkflowCheckpoint = createHybridModel('WorkflowCheckpoint', mongoose.model('WorkflowCheckpoint', workflowCheckpointSchema));
export const DecisionPassport = createHybridModel('DecisionPassport', mongoose.model('DecisionPassport', decisionPassportSchema));
export const Approval = createHybridModel('Approval', mongoose.model('Approval', approvalSchema));
export const AgentLog = createHybridModel('AgentLog', mongoose.model('AgentLog', agentLogSchema));
export const DemandHistory = createHybridModel('DemandHistory', mongoose.model('DemandHistory', demandHistorySchema));
export const DeliveryHistory = createHybridModel('DeliveryHistory', mongoose.model('DeliveryHistory', deliveryHistorySchema));
export const ConfigRule = createHybridModel('ConfigRule', mongoose.model('ConfigRule', configRuleSchema));

const graphSyncOutboxSchema = new Schema(
  {
    eventId: { type: String, required: true, unique: true },
    entityType: {
      type: String,
      required: true,
      enum: ['full', 'order', 'vendor', 'material', 'product', 'exporter', 'vehicle', 'payment', 'task', 'budget'],
    },
    entityId: { type: String, required: true },
    operation: { type: String, enum: ['upsert', 'delete', 'rebuild'], default: 'upsert' },
    status: { type: String, enum: ['pending', 'processing', 'failed', 'done'], default: 'pending', index: true },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: '' },
    nextRetryAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

export const GraphSyncOutbox = createHybridModel('GraphSyncOutbox', mongoose.model('GraphSyncOutbox', graphSyncOutboxSchema));
