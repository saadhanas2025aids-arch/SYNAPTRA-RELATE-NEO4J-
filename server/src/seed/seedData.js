import bcrypt from 'bcryptjs';
import { withBlobBatch } from '../config/blobStore.js';
import {
  User,
  Product,
  Material,
  BOM,
  Inventory,
  Vendor,
  Quotation,
  Vehicle,
  Budget,
  Payment,
  Order,
  PurchaseRecommendation,
  Delivery,
  WorkflowTask,
  WorkflowCheckpoint,
  DecisionPassport,
  Approval,
  AgentLog,
  DemandHistory,
  DeliveryHistory,
  ConfigRule,
  Exporter,
  GraphSyncOutbox,
} from '../models/index.js';

// Deterministic PRNG (Mulberry32) with seed=42 for reproducible synthetic history (MR-8, MR-11, DR-2)
function createRng(seed = 42) {
  let a = seed >>> 0;
  return function () {
    let t = (a += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function resetAndSeedDatabase() {
  return withBlobBatch(async () => {
  const rng = createRng(42);
  const now = new Date();
  const addDays = (days) => new Date(now.getTime() + days * 86400000);

  await Promise.all([
    User.deleteMany({}),
    Product.deleteMany({}),
    Material.deleteMany({}),
    BOM.deleteMany({}),
    Inventory.deleteMany({}),
    Vendor.deleteMany({}),
    Exporter.deleteMany({}),
    Quotation.deleteMany({}),
    Vehicle.deleteMany({}),
    Budget.deleteMany({}),
    Payment.deleteMany({}),
    Order.deleteMany({}),
    PurchaseRecommendation.deleteMany({}),
    Delivery.deleteMany({}),
    WorkflowTask.deleteMany({}),
    WorkflowCheckpoint.deleteMany({}),
    DecisionPassport.deleteMany({}),
    Approval.deleteMany({}),
    AgentLog.deleteMany({}),
    DemandHistory.deleteMany({}),
    DeliveryHistory.deleteMany({}),
    ConfigRule.deleteMany({}),
    GraphSyncOutbox.deleteMany({}),
  ]);

  const demoPasswordHash = await bcrypt.hash('rise2gether', 8);
  const userPasswordHash = await bcrypt.hash('12345678', 8);

  // 1. RBAC Users (covering all stakeholder personas in Section 3 + user account)
  await User.insertMany([
    {
      userId: 'USR-SABARISH',
      name: 'Sabarish K',
      email: 'sabarishk12c@gmail.com',
      passwordHash: userPasswordHash,
      role: 'manager',
      department: 'Management',
      title: 'Operations Manager',
    },
    {
      userId: 'USR-MGR',
      name: 'Arjun Menon',
      email: 'manager@rise2gether.ai',
      passwordHash: demoPasswordHash,
      role: 'manager',
      department: 'Executive',
      title: 'Operations Director & Approver',
    },
    {
      userId: 'USR-PROC',
      name: 'Priya Nair',
      email: 'procurement@rise2gether.ai',
      passwordHash: demoPasswordHash,
      role: 'procurement',
      department: 'Procurement',
      title: 'Lead Procurement Officer',
    },
    {
      userId: 'USR-FIN',
      name: 'Vikram Rao',
      email: 'finance@rise2gether.ai',
      passwordHash: demoPasswordHash,
      role: 'finance',
      department: 'Finance',
      title: 'VP of Finance & Risk',
    },
    {
      userId: 'USR-INV',
      name: 'Meera Sundaram',
      email: 'inventory@enterprise.ai',
      passwordHash: demoPasswordHash,
      role: 'inventory',
      department: 'Inventory',
      title: 'Inventory Head',
    },
    {
      userId: 'USR-OPS',
      name: 'Karthik Selvam',
      email: 'operations@rise2gether.ai',
      passwordHash: demoPasswordHash,
      role: 'operations',
      department: 'Operations & Inventory',
      title: 'Plant & Inventory Coordinator',
    },
    {
      userId: 'USR-TRN',
      name: 'Deepak Krishnan',
      email: 'transport@rise2gether.ai',
      passwordHash: demoPasswordHash,
      role: 'transport',
      department: 'Transport',
      title: 'Transport & Fleet Lead',
    },
    {
      userId: 'USR-ADM',
      name: 'Sabarish DemoOps',
      email: 'admin@rise2gether.ai',
      passwordHash: demoPasswordHash,
      role: 'admin',
      department: 'Platform Control',
      title: 'Demo Operator & System Admin',
    },
  ]);

  // 2. Global Configuration Rules (FR-3.5, MR-16)
  await ConfigRule.create({
    key: 'global',
    approvalValueThreshold: 100000,
    quoteOutlierMultiplier: 1.45,
    llmEnabled: Boolean(process.env.GEMINI_API_KEY),
    procurementWeights: {
      price: 0.3,
      leadTime: 0.25,
      reliability: 0.25,
      quality: 0.15,
      availability: 0.05,
    },
    weightHistory: [],
  });

  // 3. Products (6 finished goods)
  const products = [
    { productId: 'PROD-CHAIR', name: 'Ergonomic Task Chair', sku: 'ERG-CH-100', unit: 'units', unitCost: 2850, sellingPrice: 4600, category: 'Seating' },
    { productId: 'PROD-DESK', name: 'Modular Steel Standing Desk', sku: 'MOD-DK-200', unit: 'units', unitCost: 7400, sellingPrice: 12200, category: 'Workstations' },
    { productId: 'PROD-CABINET', name: 'Acoustic Pedestal Cabinet', sku: 'ACO-CB-300', unit: 'units', unitCost: 3900, sellingPrice: 6400, category: 'Storage' },
    { productId: 'PROD-RACK', name: 'Industrial Server Frame', sku: 'IND-RK-400', unit: 'units', unitCost: 11200, sellingPrice: 18500, category: 'Industrial' },
    { productId: 'PROD-PANEL', name: 'Acoustic Partition Panel', sku: 'ACO-PN-500', unit: 'units', unitCost: 1950, sellingPrice: 3200, category: 'Partitions' },
    { productId: 'PROD-BENCH', name: '4-Bay Collaborative Bench', sku: 'COL-BN-600', unit: 'units', unitCost: 14500, sellingPrice: 23000, category: 'Workstations' },
  ];
  await Product.insertMany(products);

  // 4. Materials (16 materials)
  const materials = [
    { materialId: 'MAT-SCREW', name: 'M8 Titanium Fastener Screws', unit: 'pcs', safetyStock: 1200, reorderPoint: 2500, standardCost: 22, category: 'Fasteners' },
    { materialId: 'MAT-STEEL', name: 'Cold-Rolled Steel Tube (2m)', unit: 'bars', safetyStock: 150, reorderPoint: 320, standardCost: 480, category: 'Metals' },
    { materialId: 'MAT-MESH', name: 'Breathable Elastomer Mesh', unit: 'sqm', safetyStock: 200, reorderPoint: 400, standardCost: 320, category: 'Textiles' },
    { materialId: 'MAT-CASTER', name: 'Twin-Wheel Nylon Caster Set', unit: 'sets', safetyStock: 180, reorderPoint: 350, standardCost: 210, category: 'Hardware' },
    { materialId: 'MAT-PISTON', name: 'Class-4 Pneumatic Gas Lift', unit: 'pcs', safetyStock: 150, reorderPoint: 300, standardCost: 430, category: 'Hydraulics' },
    { materialId: 'MAT-FOAM', name: 'High-Density Molded Cushion', unit: 'pcs', safetyStock: 160, reorderPoint: 320, standardCost: 390, category: 'Polymers' },
    { materialId: 'MAT-WOOD', name: 'FSC Birch Laminate Top', unit: 'sheets', safetyStock: 80, reorderPoint: 160, standardCost: 1450, category: 'Wood' },
    { materialId: 'MAT-MOTOR', name: 'Dual-Axis Linear Actuator', unit: 'pcs', safetyStock: 40, reorderPoint: 90, standardCost: 2400, category: 'Electronics' },
    { materialId: 'MAT-POWDER', name: 'Matte Carbon Powder Coat', unit: 'kg', safetyStock: 120, reorderPoint: 250, standardCost: 280, category: 'Coatings' },
    { materialId: 'MAT-LOCK', name: 'Biometric Cam Lock', unit: 'pcs', safetyStock: 90, reorderPoint: 180, standardCost: 520, category: 'Hardware' },
    { materialId: 'MAT-RAIL', name: 'Telescopic Ball-Bearing Slide', unit: 'pairs', safetyStock: 110, reorderPoint: 220, standardCost: 340, category: 'Hardware' },
    { materialId: 'MAT-FELT', name: 'Recycled PET Acoustic Felt', unit: 'sqm', safetyStock: 180, reorderPoint: 360, standardCost: 410, category: 'Textiles' },
    { materialId: 'MAT-ALUM', name: 'Extruded Aluminum Channel', unit: 'bars', safetyStock: 100, reorderPoint: 200, standardCost: 690, category: 'Metals' },
    { materialId: 'MAT-HINGE', name: 'Soft-Close Concealed Hinge', unit: 'pcs', safetyStock: 250, reorderPoint: 500, standardCost: 95, category: 'Hardware' },
    { materialId: 'MAT-CABLE', name: 'Braided Power Grommet Harness', unit: 'pcs', safetyStock: 90, reorderPoint: 180, standardCost: 560, category: 'Electronics' },
    { materialId: 'MAT-PACK', name: 'Reinforced Corrugated Crate', unit: 'pcs', safetyStock: 300, reorderPoint: 600, standardCost: 140, category: 'Packaging' },
  ];
  await Material.insertMany(materials);

  // 5. Bill of Materials (BOM)
  await BOM.insertMany([
    // Ergonomic Chair: 4 screws per chair (1000 chairs -> 4000 screws needed, only 2000 on hand -> shortage 2000!)
    { productId: 'PROD-CHAIR', materialId: 'MAT-SCREW', quantityPerUnit: 4 },
    { productId: 'PROD-CHAIR', materialId: 'MAT-MESH', quantityPerUnit: 1 },
    { productId: 'PROD-CHAIR', materialId: 'MAT-PISTON', quantityPerUnit: 1 },
    { productId: 'PROD-CHAIR', materialId: 'MAT-CASTER', quantityPerUnit: 1 },
    { productId: 'PROD-CHAIR', materialId: 'MAT-FOAM', quantityPerUnit: 1 },
    // Standing Desk
    { productId: 'PROD-DESK', materialId: 'MAT-STEEL', quantityPerUnit: 2 },
    { productId: 'PROD-DESK', materialId: 'MAT-WOOD', quantityPerUnit: 1 },
    { productId: 'PROD-DESK', materialId: 'MAT-MOTOR', quantityPerUnit: 1 },
    { productId: 'PROD-DESK', materialId: 'MAT-SCREW', quantityPerUnit: 12 },
    // Cabinet
    { productId: 'PROD-CABINET', materialId: 'MAT-STEEL', quantityPerUnit: 2 },
    { productId: 'PROD-CABINET', materialId: 'MAT-LOCK', quantityPerUnit: 1 },
    { productId: 'PROD-CABINET', materialId: 'MAT-RAIL', quantityPerUnit: 3 },
    { productId: 'PROD-CABINET', materialId: 'MAT-POWDER', quantityPerUnit: 1 },
    // Server Frame
    { productId: 'PROD-RACK', materialId: 'MAT-STEEL', quantityPerUnit: 6 },
    { productId: 'PROD-RACK', materialId: 'MAT-ALUM', quantityPerUnit: 4 },
    { productId: 'PROD-RACK', materialId: 'MAT-SCREW', quantityPerUnit: 24 },
    // Acoustic Panel
    { productId: 'PROD-PANEL', materialId: 'MAT-FELT', quantityPerUnit: 2 },
    { productId: 'PROD-PANEL', materialId: 'MAT-ALUM', quantityPerUnit: 2 },
    // Collaborative Bench
    { productId: 'PROD-BENCH', materialId: 'MAT-WOOD', quantityPerUnit: 4 },
    { productId: 'PROD-BENCH', materialId: 'MAT-STEEL', quantityPerUnit: 8 },
    { productId: 'PROD-BENCH', materialId: 'MAT-CABLE', quantityPerUnit: 4 },
  ]);

  // 6. Inventory (DR-1: deliberate low stock on MAT-SCREW = 2000, MAT-MOTOR = 55)
  await Inventory.insertMany([
    { materialId: 'MAT-SCREW', onHand: 2000, reserved: 0, location: 'WH-A1' },
    { materialId: 'MAT-STEEL', onHand: 1800, reserved: 120, location: 'WH-B2' },
    { materialId: 'MAT-MESH', onHand: 1450, reserved: 100, location: 'WH-A3' },
    { materialId: 'MAT-CASTER', onHand: 1300, reserved: 50, location: 'WH-A2' },
    { materialId: 'MAT-PISTON', onHand: 1250, reserved: 50, location: 'WH-A4' },
    { materialId: 'MAT-FOAM', onHand: 1300, reserved: 40, location: 'WH-C1' },
    { materialId: 'MAT-WOOD', onHand: 420, reserved: 30, location: 'WH-D1' },
    { materialId: 'MAT-MOTOR', onHand: 55, reserved: 10, location: 'WH-E1' }, // below reorder point 90!
    { materialId: 'MAT-POWDER', onHand: 520, reserved: 20, location: 'WH-C2' },
    { materialId: 'MAT-LOCK', onHand: 340, reserved: 15, location: 'WH-B1' },
    { materialId: 'MAT-RAIL', onHand: 460, reserved: 30, location: 'WH-B1' },
    { materialId: 'MAT-FELT', onHand: 780, reserved: 40, location: 'WH-C3' },
    { materialId: 'MAT-ALUM', onHand: 640, reserved: 20, location: 'WH-B3' },
    { materialId: 'MAT-HINGE', onHand: 1100, reserved: 100, location: 'WH-A1' },
    { materialId: 'MAT-CABLE', onHand: 360, reserved: 10, location: 'WH-E2' },
    { materialId: 'MAT-PACK', onHand: 1500, reserved: 100, location: 'WH-D3' },
  ]);

  // 7. Vendors (8 vendors with distinct reliability/cost profiles)
  const vendors = [
    { vendorId: 'VND-APEX', name: 'Apex Fasteners Ltd', reliability: 0.78, quality: 0.86, location: 'Coimbatore', distanceKm: 185, isPreferred: true, notes: 'Lowest cost preferred vendor, moderate late rate.' },
    { vendorId: 'VND-PRECISION', name: 'Precision Forge India', reliability: 0.96, quality: 0.95, location: 'Chennai', distanceKm: 120, isPreferred: false, notes: 'High reliability, fast 2-day turnaround.' },
    { vendorId: 'VND-TITAN', name: 'Titan Industrial Supply', reliability: 0.91, quality: 0.92, location: 'Bengaluru', distanceKm: 240, isPreferred: false, notes: 'Balanced bulk capacity and quality.' },
    { vendorId: 'VND-SURGE', name: 'Surge Components Corp', reliability: 0.84, quality: 0.82, location: 'Pune', distanceKm: 620, isPreferred: false, notes: 'Aggressive pricing spike on rush orders.' },
    { vendorId: 'VND-NOQUOTE', name: 'Vanguard Alloys Co', reliability: 0.88, quality: 0.89, location: 'Hyderabad', distanceKm: 480, isPreferred: false, notes: 'Deliberate missing quote test vendor (DR-1).' },
    { vendorId: 'VND-KINETIC', name: 'Kinetic Motion Systems', reliability: 0.94, quality: 0.93, location: 'Chennai', distanceKm: 95, isPreferred: true, notes: 'Specialist in actuators and motors.' },
    { vendorId: 'VND-METRO', name: 'Metro Steel & Polymers', reliability: 0.89, quality: 0.88, location: 'Hosur', distanceKm: 210, isPreferred: false, notes: 'Multi-material backup supplier.' },
    { vendorId: 'VND-ZENITH', name: 'Zenith Eco Textiles', reliability: 0.92, quality: 0.94, location: 'Tiruppur', distanceKm: 160, isPreferred: true, notes: 'Acoustic felt and mesh specialist.' },
  ];
  await Vendor.insertMany(vendors);

  // 8. Vendor Quotations (3+ per key material, including outlier quote & missing quote per DR-1)
  await Quotation.insertMany([
    // MAT-SCREW (Golden Scenario: 2000+ shortage, unit prices tuned so purchase crosses ₹1,00,000 threshold!)
    { quoteId: 'QT-SCR-1', vendorId: 'VND-APEX', materialId: 'MAT-SCREW', unitPrice: 52, moq: 500, leadTimeDays: 5, capacity: 5000 },
    { quoteId: 'QT-SCR-2', vendorId: 'VND-PRECISION', materialId: 'MAT-SCREW', unitPrice: 58, moq: 300, leadTimeDays: 2, capacity: 4500 },
    { quoteId: 'QT-SCR-3', vendorId: 'VND-TITAN', materialId: 'MAT-SCREW', unitPrice: 55, moq: 400, leadTimeDays: 3, capacity: 6000 },
    { quoteId: 'QT-SCR-4', vendorId: 'VND-SURGE', materialId: 'MAT-SCREW', unitPrice: 118, moq: 200, leadTimeDays: 2, capacity: 3500 }, // Unusually high quote (>1.45x avg -> Finance anomaly!)
    { quoteId: 'QT-SCR-5', vendorId: 'VND-NOQUOTE', materialId: 'MAT-SCREW', unitPrice: 0.01, moq: 100, leadTimeDays: 4, capacity: 1000, isMissingQuote: true }, // Missing quote!

    // MAT-STEEL
    { quoteId: 'QT-STL-1', vendorId: 'VND-METRO', materialId: 'MAT-STEEL', unitPrice: 465, moq: 50, leadTimeDays: 3, capacity: 1200 },
    { quoteId: 'QT-STL-2', vendorId: 'VND-TITAN', materialId: 'MAT-STEEL', unitPrice: 490, moq: 40, leadTimeDays: 2, capacity: 1500 },
    { quoteId: 'QT-STL-3', vendorId: 'VND-PRECISION', materialId: 'MAT-STEEL', unitPrice: 515, moq: 30, leadTimeDays: 2, capacity: 900 },

    // MAT-MOTOR
    { quoteId: 'QT-MOT-1', vendorId: 'VND-KINETIC', materialId: 'MAT-MOTOR', unitPrice: 2350, moq: 20, leadTimeDays: 3, capacity: 300 },
    { quoteId: 'QT-MOT-2', vendorId: 'VND-PRECISION', materialId: 'MAT-MOTOR', unitPrice: 2550, moq: 15, leadTimeDays: 2, capacity: 250 },
    { quoteId: 'QT-MOT-3', vendorId: 'VND-SURGE', materialId: 'MAT-MOTOR', unitPrice: 4100, moq: 10, leadTimeDays: 2, capacity: 200 }, // High outlier

    // MAT-WOOD
    { quoteId: 'QT-WOD-1', vendorId: 'VND-METRO', materialId: 'MAT-WOOD', unitPrice: 1420, moq: 20, leadTimeDays: 4, capacity: 500 },
    { quoteId: 'QT-WOD-2', vendorId: 'VND-TITAN', materialId: 'MAT-WOOD', unitPrice: 1510, moq: 20, leadTimeDays: 2, capacity: 400 },
    { quoteId: 'QT-WOD-3', vendorId: 'VND-APEX', materialId: 'MAT-WOOD', unitPrice: 1390, moq: 30, leadTimeDays: 5, capacity: 450 },

    // MAT-MESH & MAT-FELT
    { quoteId: 'QT-MSH-1', vendorId: 'VND-ZENITH', materialId: 'MAT-MESH', unitPrice: 310, moq: 50, leadTimeDays: 2, capacity: 1000 },
    { quoteId: 'QT-MSH-2', vendorId: 'VND-METRO', materialId: 'MAT-MESH', unitPrice: 340, moq: 50, leadTimeDays: 3, capacity: 800 },
    { quoteId: 'QT-MSH-3', vendorId: 'VND-TITAN', materialId: 'MAT-MESH', unitPrice: 355, moq: 40, leadTimeDays: 4, capacity: 900 },
    { quoteId: 'QT-FLT-1', vendorId: 'VND-ZENITH', materialId: 'MAT-FELT', unitPrice: 395, moq: 40, leadTimeDays: 2, capacity: 900 },
    { quoteId: 'QT-FLT-2', vendorId: 'VND-METRO', materialId: 'MAT-FELT', unitPrice: 425, moq: 40, leadTimeDays: 3, capacity: 700 },
    { quoteId: 'QT-FLT-3', vendorId: 'VND-APEX', materialId: 'MAT-FELT', unitPrice: 440, moq: 50, leadTimeDays: 5, capacity: 600 },
  ]);

  // 9. Vehicles & Transporters (5 vehicles)
  await Vehicle.insertMany([
    { vehicleId: 'VEH-TRK-01', name: 'Ashok Leyland Heavy Carrier #01', transporterName: 'Ashok Logistics TN', plateNumber: 'TN-01-AQ-4421', type: 'Heavy Truck', capacityUnits: 8000, costPerKm: 42, available: true, baseLocation: 'Chennai Hub' },
    { vehicleId: 'VEH-TRK-02', name: 'BharatBenz Regional Express #02', transporterName: 'Kovai Freight Movers', plateNumber: 'TN-37-BK-9012', type: 'Medium Truck', capacityUnits: 4500, costPerKm: 31, available: true, baseLocation: 'Coimbatore Hub' },
    { vehicleId: 'VEH-VAN-03', name: 'Tata Ace Rapid Shuttle #03', transporterName: 'Madras Express Carriers', plateNumber: 'TN-09-CX-1180', type: 'Sprinter Van', capacityUnits: 1500, costPerKm: 18, available: true, baseLocation: 'Chennai Hub' },
    { vehicleId: 'VEH-TRK-04', name: 'Eicher Pro Freight #04', transporterName: 'Deccan Fleet Lines', plateNumber: 'KA-03-DM-7734', type: 'Medium Truck', capacityUnits: 5000, costPerKm: 34, available: true, baseLocation: 'Bengaluru Hub' },
    { vehicleId: 'VEH-TRK-05', name: 'Volvo Cold/Protected Rig #05', transporterName: 'BlueStar Cold Chain', plateNumber: 'TN-22-EV-5509', type: 'Heavy Truck', capacityUnits: 10000, costPerKm: 54, available: false, baseLocation: 'Hosur Hub' },
  ]);

  // 9b. Exporters / Customer Companies
  await Exporter.insertMany([
    { exporterId: 'EXP-HORIZON', companyName: 'Horizon Tech Parks', contactPerson: 'Raghav Iyer', city: 'Bengaluru', country: 'India', gstNumber: '29AABCH1234F1Z2', email: 'procurement@horizontech.in', notes: 'Enterprise campus workstations & chairs' },
    { exporterId: 'EXP-DECCAN', companyName: 'Deccan Export Ventures', contactPerson: 'Kavitha Rajan', city: 'Chennai', country: 'India', gstNumber: '33AABCD5678M1Z9', email: 'ops@deccanexports.in', notes: 'South India export fulfillment port partner' },
    { exporterId: 'EXP-APEXMOB', companyName: 'Apex Mobility Exports', contactPerson: 'Suresh Babu', city: 'Hosur', country: 'India', gstNumber: '33AABCA8899K1Z4', email: 'supply@apexmobility.in', notes: 'Industrial racks and export assembly' },
    { exporterId: 'EXP-SLM', companyName: 'Southern Loom Logistics', contactPerson: 'Anitha Devi', city: 'Tiruppur', country: 'India', gstNumber: '33AABCS4411P1Z7', email: 'dispatch@southernloom.in', notes: 'Textile & export packaging corridors' },
  ]);

  // 10. Budgets & Payments (DR-1: overdue payment + duplicate invoice + normal history)
  await Budget.insertMany([
    { department: 'Procurement', allocated: 1200000, spent: 420000, committed: 110000 },
    { department: 'Transport', allocated: 350000, spent: 115000, committed: 25000 },
    { department: 'Operations', allocated: 600000, spent: 240000, committed: 60000 },
  ]);

  const paymentRows = [
    { paymentId: 'PAY-1001', vendorId: 'VND-APEX', invoiceNo: 'INV-8841', amount: 48500, dueDate: addDays(-6), status: 'overdue', department: 'Procurement', anomalyReason: 'Overdue payable (6 days past due)' },
    { paymentId: 'PAY-1002', vendorId: 'VND-SURGE', invoiceNo: 'INV-9012', amount: 92000, dueDate: addDays(5), status: 'flagged', department: 'Procurement', anomalyReason: 'Duplicate invoice number INV-9012 detected' },
    { paymentId: 'PAY-1003', vendorId: 'VND-SURGE', invoiceNo: 'INV-9012', amount: 92000, dueDate: addDays(5), status: 'flagged', department: 'Procurement', anomalyReason: 'Duplicate invoice number INV-9012 detected' },
    { paymentId: 'PAY-1004', vendorId: 'VND-PRECISION', invoiceNo: 'INV-7710', amount: 164000, dueDate: addDays(4), status: 'flagged', department: 'Procurement', anomalyReason: 'Amount 3.1x above vendor historical mean (z=2.84)' },
  ];
  const normalVendors = ['VND-APEX', 'VND-PRECISION', 'VND-TITAN', 'VND-KINETIC', 'VND-METRO', 'VND-ZENITH'];
  for (let i = 5; i <= 22; i++) {
    const vId = normalVendors[i % normalVendors.length];
    paymentRows.push({
      paymentId: `PAY-${1000 + i}`,
      vendorId: vId,
      invoiceNo: `INV-${7000 + i}`,
      amount: Math.round(28000 + rng() * 34000),
      dueDate: addDays(-30 + i * 2),
      status: i < 16 ? 'paid' : 'pending',
      department: 'Procurement',
    });
  }
  await Payment.insertMany(paymentRows);

  // 11. Sample Orders (4 orders including Golden Storyline + Delayed Task + Infeasible Deadline)
  await Order.insertMany([
    {
      orderId: 'ORD-2026-001',
      customer: 'Horizon Tech Parks',
      productId: 'PROD-CHAIR',
      quantity: 1000,
      dueDate: addDays(6),
      deliveryLocation: 'Bengaluru',
      status: 'awaiting_approval',
      riskScore: 78,
      priority: 'critical',
      notes: 'Golden Storyline: 1000 Ergonomic Chairs requiring 4000 screws (2000 shortage).',
      llmModeUsed: 'rule_fallback',
    },
    {
      orderId: 'ORD-2026-002',
      customer: 'Astra BioLabs',
      productId: 'PROD-DESK',
      quantity: 80,
      dueDate: addDays(9),
      deliveryLocation: 'Hyderabad',
      status: 'delayed',
      riskScore: 69,
      priority: 'urgent',
      notes: 'Actuator sourcing bottleneck + delayed assembly QA task.',
      llmModeUsed: 'rule_fallback',
    },
    {
      orderId: 'ORD-2026-003',
      customer: 'Verve CoWorking Hub',
      productId: 'PROD-PANEL',
      quantity: 150,
      dueDate: addDays(12),
      deliveryLocation: 'Coimbatore',
      status: 'executing',
      riskScore: 22,
      priority: 'standard',
      notes: 'Stock sufficient; auto-reserved via low-risk autonomy.',
      llmModeUsed: 'rule_fallback',
    },
    {
      orderId: 'ORD-2026-004',
      customer: 'Nexus Data Centers',
      productId: 'PROD-RACK',
      quantity: 120,
      dueDate: addDays(1),
      deliveryLocation: 'Pune',
      status: 'delayed',
      riskScore: 94,
      priority: 'critical',
      blockingConstraint: 'Deadline of 1 day violates minimum vendor lead time (2 days) & vehicle transit window.',
      notes: 'Infeasible deadline escalation test case (DR-1 / T11).',
      llmModeUsed: 'rule_fallback',
    },
  ]);

  // 12. Golden Storyline Purchase Recommendation, Delivery, Tasks, Decision Passport & Pending Approval
  await PurchaseRecommendation.create({
    recId: 'REC-001',
    orderId: 'ORD-2026-001',
    materialId: 'MAT-SCREW',
    allocations: [
      {
        vendorId: 'VND-APEX',
        vendorName: 'Apex Fasteners Ltd',
        quantity: 2000,
        unitPrice: 52,
        subtotal: 104000,
        leadTimeDays: 5,
        score: 0.74,
        delayProbability: 0.31,
      },
    ],
    totalQuantity: 2000,
    totalValue: 104000,
    status: 'awaiting_approval',
  });

  await Delivery.create([
    {
      deliveryId: 'DEL-001',
      orderId: 'ORD-2026-001',
      recId: 'REC-001',
      vehicleId: 'VEH-TRK-02',
      vendorId: 'VND-APEX',
      scheduledDays: 5,
      estimatedCost: 5735,
      missesDueDate: false,
      status: 'draft',
    },
    {
      deliveryId: 'DEL-003',
      orderId: 'ORD-2026-003',
      vehicleId: 'VEH-VAN-03',
      vendorId: 'VND-ZENITH',
      scheduledDays: 2,
      estimatedCost: 2880,
      missesDueDate: false,
      status: 'scheduled',
    },
  ]);

  await WorkflowTask.insertMany([
    { taskId: 'TSK-101', orderId: 'ORD-2026-001', step: 'Material Allocation (Screws)', department: 'Inventory', ownerAgent: 'Inventory', status: 'blocked', dueDate: addDays(2), dependsOn: [], delayDays: 0 },
    { taskId: 'TSK-102', orderId: 'ORD-2026-001', step: 'PO Issuance & Dispatch', department: 'Procurement', ownerAgent: 'Procurement', status: 'pending', dueDate: addDays(3), dependsOn: ['TSK-101'], delayDays: 0 },
    { taskId: 'TSK-103', orderId: 'ORD-2026-001', step: 'Chair Frame Assembly', department: 'Operations', ownerAgent: 'Operations', status: 'pending', dueDate: addDays(5), dependsOn: ['TSK-102'], delayDays: 0 },
    { taskId: 'TSK-104', orderId: 'ORD-2026-001', step: 'Outbound Customer Fleet', department: 'Transport', ownerAgent: 'Transport', status: 'pending', dueDate: addDays(6), dependsOn: ['TSK-103'], delayDays: 0 },
    { taskId: 'TSK-201', orderId: 'ORD-2026-002', step: 'Actuator Inspection', department: 'Operations', ownerAgent: 'Operations', status: 'delayed', dueDate: addDays(-1), dependsOn: [], delayDays: 2 },
    { taskId: 'TSK-202', orderId: 'ORD-2026-002', step: 'Desk Motor Integration', department: 'Operations', ownerAgent: 'Operations', status: 'blocked', dueDate: addDays(4), dependsOn: ['TSK-201'], delayDays: 2 },
  ]);

  await DecisionPassport.create({
    passportId: 'PSP-ORD-2026-001',
    orderId: 'ORD-2026-001',
    riskTier: 'high',
    autonomyAction: 'approval_required',
    selectedVendorId: 'VND-APEX',
    selectedSummary: 'Procure 2,000 M8 Titanium Screws from Apex Fasteners Ltd @ ₹52/unit (₹1,04,000) + Regional Express #02',
    reasoning: 'Order requires 4,000 screws; 2,000 on hand yields a 2,000-unit shortage. Apex Fasteners scores highest on price (₹52) but leaves only 1 day slack and carries a 31% ML delay probability. Total value ₹1,04,000 exceeds ₹1,00,000 threshold, plus Surge Components Corp submitted an anomalous ₹118 outlier quote.',
    tradeoffSummary: 'Apex saves ₹12,000 vs Precision Forge (₹58/unit) but takes 5 days vs 2 days and has 78% vs 96% reliability.',
    factors: [
      { label: 'Required Screws', value: '4,000 pcs' },
      { label: 'On-Hand Stock', value: '2,000 pcs' },
      { label: 'Net Shortage', value: '2,000 pcs' },
      { label: 'Selected Unit Price', value: '₹52 / pc' },
      { label: 'Total PO Value', value: '₹1,04,000' },
      { label: 'Lead Time vs Due', value: '5d vs 6d due' },
    ],
    constraintsApplied: [
      'Excluded VND-NOQUOTE (missing quotation)',
      'Budget headroom verified: ₹6,70,000 available',
      'Vehicle VEH-TRK-02 capacity 4,500 >= 2,000 units',
    ],
    alternatives: [
      { vendorId: 'VND-APEX', vendorName: 'Apex Fasteners Ltd', unitPrice: 52, totalCost: 104000, leadTimeDays: 5, reliability: 0.78, score: 0.74, delayProbability: 0.31 },
      { vendorId: 'VND-PRECISION', vendorName: 'Precision Forge India', unitPrice: 58, totalCost: 116000, leadTimeDays: 2, reliability: 0.96, score: 0.86, delayProbability: 0.06 },
      { vendorId: 'VND-TITAN', vendorName: 'Titan Industrial Supply', unitPrice: 55, totalCost: 110000, leadTimeDays: 3, reliability: 0.91, score: 0.81, delayProbability: 0.12 },
    ],
    whatIfScenarios: [
      { strategy: 'Continue with Apex (100%)', expectedCost: 109735, p95Cost: 118400, expectedDelayDays: 1.4, slaBreachProb: 0.34, riskLabel: 'HIGH' },
      { strategy: 'Switch to Precision Forge (100%)', expectedCost: 119840, p95Cost: 124900, expectedDelayDays: 0.1, slaBreachProb: 0.04, riskLabel: 'LOW' },
      { strategy: 'Split 50/50 Apex + Precision', expectedCost: 115200, p95Cost: 121600, expectedDelayDays: 0.5, slaBreachProb: 0.12, riskLabel: 'MEDIUM' },
    ],
    mlDrivers: [
      { feature: 'Vendor Historical Late Rate', impact: '+0.42', detail: '22% historical late deliveries' },
      { feature: 'Schedule Slack (1 day)', impact: '+0.28', detail: 'Tight 5d lead time on 6d order' },
      { feature: 'Distance (185 km)', impact: '+0.11', detail: 'Coimbatore corridor' },
    ],
    rulesTriggered: ['PURCHASE_VALUE > ₹1,00,000', 'FINANCE_QUOTE_OUTLIER (VND-SURGE ₹118)'],
    toolSources: ['Inventory.BOM_Check', 'Quant.TOPSIS_Score', 'Quant.RF_DelayClassifier', 'Quant.PuLP_Optimizer', 'Quant.MonteCarlo_500'],
    financeFlags: ['VND-SURGE quoted ₹118/pc (+93% above mean)', 'VND-APEX has 1 overdue payable (PAY-1001)'],
    totalValue: 104000,
    status: 'active',
  });

  await Approval.create({
    approvalId: 'APR-001',
    passportId: 'PSP-ORD-2026-001',
    orderId: 'ORD-2026-001',
    recId: 'REC-001',
    title: 'Approve Purchase Split for ORD-2026-001 (2,000 M8 Screws)',
    triggerRules: ['PURCHASE_VALUE > ₹1,00,000', 'FINANCE_QUOTE_OUTLIER'],
    riskTier: 'high',
    recommendedVendorId: 'VND-APEX',
    recommendedQuantity: 2000,
    estimatedCost: 104000,
    status: 'pending',
  });

  await WorkflowCheckpoint.create({
    orderId: 'ORD-2026-001',
    currentState: 'awaiting_approval',
    sharedState: {
      materialId: 'MAT-SCREW',
      shortageQty: 2000,
      excludedVendorIds: [],
      selectedVendorId: 'VND-APEX',
      recId: 'REC-001',
    },
    history: [
      { state: 'received', timestamp: addDays(-0.1), note: 'Order ORD-2026-001 validated' },
      { state: 'checked', timestamp: addDays(-0.08), note: 'Shortage detected: 2,000 MAT-SCREW' },
      { state: 'sourcing', timestamp: addDays(-0.05), note: 'Evaluated 4 active vendors, excluded VND-NOQUOTE' },
      { state: 'awaiting_approval', timestamp: addDays(-0.02), note: 'Paused for human approval (Value > ₹1,00,000)' },
    ],
  });

  // 13. Synthetic Historical Demand (365 days x 6 products -> MR-8)
  const demandDocs = [];
  const baseDemands = {
    'PROD-CHAIR': 42,
    'PROD-DESK': 16,
    'PROD-CABINET': 22,
    'PROD-RACK': 8,
    'PROD-PANEL': 30,
    'PROD-BENCH': 6,
  };
  for (let d = 365; d >= 1; d--) {
    const dt = addDays(-d);
    const dayOfYear = 365 - d;
    for (const p of products) {
      const base = baseDemands[p.productId];
      const trend = 1 + (dayOfYear / 365) * 0.22;
      const seasonal = 1 + 0.14 * Math.sin((2 * Math.PI * dayOfYear) / 7) + 0.06 * Math.cos((2 * Math.PI * dayOfYear) / 7);
      const noise = 0.94 + rng() * 0.12;
      demandDocs.push({
        productId: p.productId,
        date: dt,
        quantity: Math.max(1, Math.round(base * trend * seasonal * noise)),
      });
    }
  }
  await DemandHistory.insertMany(demandDocs);

  // 14. Synthetic Historical Deliveries (1,080 rows -> MR-11 for RF delay classifier)
  const deliveryDocs = [];
  for (let i = 0; i < 1080; i++) {
    const v = vendors[i % vendors.length];
    const promisedDays = 2 + Math.floor(rng() * 5);
    const orderSize = 100 + Math.floor(rng() * 3500);
    const seasonIndex = Math.floor(rng() * 4); // 0..3
    // Real learnable signal from vendor reliability, distance, orderSize, and peak season (MR-12 target AUC > 0.75)
    const lateProb = Math.min(
      0.95,
      Math.max(
        0.02,
        (1 - v.reliability) * 2.35 + (v.distanceKm > 280 ? 0.28 : 0) + (orderSize > 2200 ? 0.24 : 0) + (seasonIndex === 3 ? 0.16 : 0) - 0.12
      )
    );
    const wasLate = rng() < lateProb;
    const actualDays = wasLate ? promisedDays + 1 + Math.floor(rng() * 3) : promisedDays;
    deliveryDocs.push({
      vendorId: v.vendorId,
      promisedDays,
      actualDays,
      orderSize,
      distanceKm: v.distanceKm,
      seasonIndex,
      wasLate,
    });
  }
  await DeliveryHistory.insertMany(deliveryDocs);

  // 15. Initial Audit Trail Logs
  await AgentLog.insertMany([
    {
      logId: 'LOG-INIT-1',
      timestamp: addDays(-0.1),
      orderId: 'ORD-2026-001',
      agent: 'Inventory',
      action: 'BOM_SHORTAGE_CHECK',
      mode: 'deterministic',
      inputSummary: '1,000 Ergonomic Task Chairs (BOM: 4 screws/unit)',
      outputSummary: 'On-hand 2,000 screws < required 4,000. Net shortage: 2,000 MAT-SCREW.',
      status: 'warning',
      durationMs: 18,
    },
    {
      logId: 'LOG-INIT-2',
      timestamp: addDays(-0.08),
      orderId: 'ORD-2026-001',
      agent: 'Procurement',
      action: 'VENDOR_SCORING_AND_OPTIMIZATION',
      mode: 'deterministic',
      inputSummary: 'Need 2,000 MAT-SCREW across 5 vendors',
      outputSummary: 'Excluded VND-NOQUOTE (missing quote). Recommended VND-APEX @ ₹52/unit (₹1,04,000).',
      status: 'success',
      durationMs: 64,
    },
    {
      logId: 'LOG-INIT-3',
      timestamp: addDays(-0.06),
      orderId: 'ORD-2026-001',
      agent: 'Transport',
      action: 'VEHICLE_ASSIGNMENT',
      mode: 'deterministic',
      inputSummary: '2,000 units from Coimbatore Hub',
      outputSummary: 'Assigned BharatBenz Regional Express #02 (ETA 5d, ₹5,735).',
      status: 'success',
      durationMs: 22,
    },
    {
      logId: 'LOG-INIT-4',
      timestamp: addDays(-0.05),
      orderId: 'ORD-2026-001',
      agent: 'Finance',
      action: 'ANOMALY_AND_BUDGET_AUDIT',
      mode: 'deterministic',
      inputSummary: 'PO ₹1,04,000 + vendor quotes + payables',
      outputSummary: 'Flagged VND-SURGE outlier quote (₹118) & VND-APEX overdue invoice PAY-1001.',
      status: 'warning',
      durationMs: 31,
    },
    {
      logId: 'LOG-INIT-5',
      timestamp: addDays(-0.04),
      orderId: 'ORD-2026-001',
      agent: 'Operations',
      action: 'RIPPLE_AND_DEPENDENCY_CHECK',
      mode: 'deterministic',
      inputSummary: '4 workflow tasks traced via NetworkX',
      outputSummary: 'Mapped material allocation -> PO -> Frame Assembly -> Outbound Fleet.',
      status: 'warning',
      durationMs: 29,
    },
    {
      logId: 'LOG-INIT-6',
      timestamp: addDays(-0.02),
      orderId: 'ORD-2026-001',
      agent: 'Orchestrator',
      action: 'HITL_CHECKPOINT_PAUSE',
      mode: 'deterministic',
      inputSummary: 'Consolidated Decision Passport PSP-ORD-2026-001',
      outputSummary: 'Paused in AWAITING_APPROVAL (Rule: VALUE > ₹1,00,000).',
      status: 'info',
      durationMs: 25,
    },
  ]);

  return {
    users: 5,
    products: products.length,
    materials: materials.length,
    vendors: vendors.length,
    orders: 4,
    demandHistory: demandDocs.length,
    deliveryHistory: deliveryDocs.length,
  };
  });
}
