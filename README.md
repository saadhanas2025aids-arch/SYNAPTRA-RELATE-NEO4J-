# SYNAPTRA — Autonomous Enterprise Operations Platform

> **Relate by Neo4j Hackathon Edition · Team Rise2Gether**  
> **Core Stack:** React 19 + Vite · Express 5 + Node.js · MongoDB (Mongoose) · **Relate Embedded Graph (`@relate/relate`)** · Python FastAPI Quant Sidecar · Google Gemini (`gemini-3.5-flash-lite`)

---

## A. Project Overview

**SYNAPTRA** is an AI-powered autonomous enterprise operations control tower that coordinates customer order fulfillment across **Inventory, Procurement, Transport, Finance, and Operations**, with human-in-the-loop (HITL) governance and Decision Passports.

### Problem
Enterprise supply chains often evaluate inventory, supplier quotes, fleet capacity, payable anomalies, and production tasks in disconnected silos. Without persistent cross-entity memory:
- An inventory check on one order is unaware of competing open orders claiming the same raw materials.
- Procurement scores vendors without durable visibility into prior rejections, exclusions, or overdue financial exposure across orders.
- Ripple-impact analysis has to rebuild temporary graphs from scratch on every request, losing decision lineage.

### Solution Overview
SYNAPTRA integrates **Relate** (`@relate/relate`, an embedded Rust openCypher property-graph engine) directly into the Express control tower as a **persistent shared graph intelligence layer** alongside MongoDB:
- **MongoDB** remains the authoritative transactional source of truth.
- **Relate** maintains a persistent local directory-based property graph (`RELATE_DB_PATH`) synchronized via a MongoDB-backed outbox (`GraphSyncOutbox`) and full reconciliation.
- All **six existing automated agents** query and enrich shared multi-hop graph context during order planning, replanning, approval decisions, and natural-language queries.

---

## B. Core Architecture

```mermaid
flowchart LR
  UI["React 19 + Vite SPA\n(client/)"] -->|HTTPS REST + SSE| API["Express 5 Control Tower\n(server/src/index.js)"]
  API -->|RBAC / JWT| ORCH["6-Agent Orchestrator\n(orchestrator.js)"]
  ORCH -->|Primary Source of Truth| MONGO[("MongoDB\n(23 Mongoose Models + Outbox)")]
  ORCH -->|Parameterized Cypher\nSingle-Writer Mutex| RELATE[("Relate Graph Store\n@relate/relate Directory WAL")]
  ORCH -->|Forecast, RF Delay,\nPuLP MILP, IsolationForest| QUANT["Python FastAPI Quant Sidecar\n(quant/app.py :8010)"]
  ORCH -->|Structured JSON + Tools| GEMINI["Google Gemini API\n(Rule Fallback Ready)"]
```

- **React + Vite Frontend (`client/`)**: Presents the Overview, Approvals, Orders, Suppliers, Warehouse, Finance, Activity views, Decision Passports, Leaflet + OSRM route map, and `RippleGraphPanel` (3D Canvas + 2D Cytoscape).
- **Express Backend (`server/`)**: Enforces JWT authentication and role-based permissions (`rbac.js`), runs the 6-agent pipeline (`orchestrator.js`), manages Relate lifecycle/queries (`relateGraphService.js`), and handles durable synchronization (`graphSyncService.js`).
- **MongoDB**: Stores all 23 collections including operational entities, synthetic history, audit logs, and `GraphSyncOutbox`.
- **Relate Graph Database (`@relate/relate`)**: Embedded in-process graph engine persisting nodes, relationships, and uniqueness constraints in a local directory store.
- **Python FastAPI Quant Sidecar (`quant/`)**: Executes Holt-Winters demand forecasting, Random Forest delay prediction, TOPSIS-style scoring, PuLP MILP purchase optimization, Monte Carlo what-if simulation, Isolation Forest anomaly detection, and NetworkX fallback ripple analysis.
- **Gemini Layer (`geminiService.js`)**: Produces schema-validated (`zod`) agent findings and powers the `⌘K` / `Ctrl+K` natural-language command assistant with automatic deterministic fallback.

---

## C. Relate Integration

### Why Relate Was Introduced
Previously, SYNAPTRA reconstructed a transient NetworkX graph per request (`buildGraphSnapshot()`), with no durable graph state, no uniqueness constraints, and no shared cross-order agent context. Embedding Relate provides sub-millisecond in-process Cypher traversals, schema-level uniqueness constraints, and persistent multi-hop dependency context across all six agents.

### Graph Schema (Nodes, Relationships & Stable IDs)

```mermaid
flowchart TD
  DEPT["Department\n(name)"] -->|OWNS| ORD["Order\n(orderId)"]
  DEPT -->|OWNS| TSK["WorkflowTask\n(taskId)"]
  EXP["Exporter\n(exporterId)"] -->|HANDLES| ORD
  ORD -->|REQUIRES| PROD["Product\n(productId)"]
  PROD -->|REQUIRES_MATERIAL| MAT["Material\n(materialId)"]
  VND["Vendor\n(vendorId)"] -->|SUPPLIES / PROVIDES_QUOTATION| MAT
  ORD -->|HAS_RECOMMENDATION| REC["PurchaseRecommendation\n(recId)"]
  REC -->|SELECTS_VENDOR| VND
  ORD -->|EXCLUDES_VENDOR| VND
  ORD -->|HAS_DELIVERY| DEL["Delivery\n(deliveryId)"]
  DEL -->|USES_VEHICLE| VEH["Vehicle\n(vehicleId)"]
  ORD -->|HAS_TASK| TSK
  TSK -->|DEPENDS_ON| TSK
  ORD -->|HAS_PASSPORT| PSP["DecisionPassport\n(passportId)"]
  PSP -->|HAS_APPROVAL| APR["Approval\n(approvalId)"]
  VND -->|HAS_PAYMENT| PAY["Payment\n(paymentId)"]
```

- **Stable Identifiers (13 Uniqueness Constraints)**: `Department.name`, `Product.productId`, `Material.materialId`, `Vendor.vendorId`, `Exporter.exporterId`, `Vehicle.vehicleId`, `Order.orderId`, `PurchaseRecommendation.recId`, `Delivery.deliveryId`, `WorkflowTask.taskId`, `DecisionPassport.passportId`, `Approval.approvalId`, `Payment.paymentId`.
- **High-Volume Data Exclusion**: `DemandHistory` (2,190 rows), `DeliveryHistory` (1,080 rows), and `AgentLog` streams stay in MongoDB rather than inflating Relate's in-memory graph.
- **Source of Truth & Synchronization**: MongoDB commits first. `syncGraphEntity()` writes a `GraphSyncOutbox` record and performs an idempotent `MERGE`-based Cypher update inside a serialized write transaction. If Relate fails, the outbox record is marked `failed` with exponential backoff and `AgentLog` records `GRAPH_SYNC_DEFERRED` without failing the MongoDB transaction. Full reconciliation (`rebuildGraphFromMongo()`) runs on `/api/admin/reset`, `/api/admin/graph/rebuild`, or empty-graph bootstrap.

---

## D. Six Existing Automated Agents

All six existing agents retain their original mathematical formulas, Quant sidecar calls, Gemini prompts, and approval rules while sharing Relate graph context:

1. **Orchestrator (`Orchestrator`)**:
   - *Responsibility*: Drives order state machine, evaluates HITL approval rules, generates `DecisionPassport`, handles `replanOrder` and `handleApprovalDecision`, and powers `/api/chat`.
   - *Relate Usage*: Reads `getOrderGraphContext` and `getDecisionLineageContext` (including excluded vendors and approval history); persists `DecisionPassport`, `Approval`, `EXCLUDES_VENDOR`, and replan/decision lineage.
2. **Inventory (`Inventory`)**:
   - *Responsibility*: Checks BOM vs `Inventory` (`onHand - reserved`), detects shortages, fetches 14-day demand forecast, and auto-reserves stock on zero-shortage orders.
   - *Relate Usage*: Reads `getMaterialDependencyContext` to detect competing open orders and dependent products sharing the same material; syncs updated `Material` stock/reservations and auto-completed `Order` state.
3. **Procurement (`Procurement`)**:
   - *Responsibility*: Filters quotations, predicts delivery delay, ranks vendors via 5-criterion weighted scoring, runs PuLP MILP purchase optimization, and escalates infeasible plans.
   - *Relate Usage*: Reads `getOrderGraphContext`, `getMaterialDependencyContext`, and `getVendorDependencyContext` (excluded vendors, prior rejections, active order concentration, flagged payments, alternative suppliers); writes `PurchaseRecommendation`, `SELECTS_VENDOR`, and `EXCLUDES_VENDOR`.
4. **Transport (`Transport`)**:
   - *Responsibility*: Assigns lowest-cost available vehicle meeting capacity, checks due-date feasibility, and supports TN/India route mapping (`routeMapService.js`).
   - *Relate Usage*: Reads `getVehicleCommitmentContext` and `Exporter HANDLES Order` context to surface active vehicle commitments/conflicts; writes `Delivery`, `HAS_DELIVERY`, and `USES_VEHICLE`.
5. **Finance (`Finance`)**:
   - *Responsibility*: Checks department budget headroom, flags quote outliers (`> quoteOutlierMultiplier * median`), and detects payment anomalies (Isolation Forest, Z-score, duplicates, overdue).
   - *Relate Usage*: Reads `getFinancialExposureContext` (multi-order vendor spend exposure across open/approved recommendations + connected `Payment`s + `Department` budgets); syncs `Payment` nodes and financial flags on `DecisionPassport`.
6. **Operations (`Operations`)**:
   - *Responsibility*: Creates `WorkflowTask` dependency chains, tracks delays, and computes cross-department ripple impact.
   - *Relate Usage*: Reads `getWorkflowDependencyContext` and executes bounded multi-hop Cypher traversal (`getRippleImpactFromGraph`) across orders, vendors, materials, vehicles, tasks, and departments (with `quant.analyzeRipple` NetworkX preserved as fallback); writes `WorkflowTask`, `DEPENDS_ON`, and `Department OWNS WorkflowTask`.

---

## E. Technology Stack

- **Frontend (`client/package.json`)**: `react` `^19.3.1`, `react-dom` `^19.3.1`, `vite` `^8.4.0`, `@vitejs/plugin-react` `^6.3.1`, `cytoscape` `^3.35.0`, `leaflet` `^1.9.4`, `recharts` `^3.11.3`, `lucide-react` `^1.86.0`, `react-router-dom` `^7.18.7`.
- **Backend (`server/package.json`)**: `express` `^5.3.0`, `mongoose` `^9.13.1`, `@relate/relate` `^1.6.0`, `@google/genai` `^3.6.1`, `@vercel/blob` `^2.9.0`, `jsonwebtoken` `^9.0.3`, `bcryptjs` `^3.0.3`, `zod` `^4.6.7`, `axios` `^1.21.1`, `cors` `^2.8.6`, `dotenv` `^18.0.10`.
- **Quant Sidecar (`quant/requirements.txt`)**: `fastapi`, `uvicorn`, `pandas`, `numpy`, `scikit-learn`, `statsmodels`, `pulp`, `networkx`, `joblib`, `pydantic`.

---

## F. Repository Structure

```text
SYNAPTRA/
├── api/
│   └── index.js                         # Vercel serverless entrypoint (non-persistent)
├── client/
│   ├── index.html
│   ├── package.json
│   ├── vite.config.js                   # Dev server :5175 -> proxies /api to :5050
│   └── src/
│       ├── api.js
│       ├── App.jsx
│       ├── index.css
│       └── components/
│           ├── AgentNeuralRail.jsx
│           ├── AgentTimeline.jsx
│           ├── AuditChaosView.jsx
│           ├── AuthPage.jsx
│           ├── DecisionPassportPanel.jsx
│           ├── FinanceView.jsx
│           ├── InventoryOpsView.jsx
│           ├── LoginDialog.jsx
│           ├── OrdersView.jsx
│           ├── PageVisualBanner.jsx
│           ├── ProcurementView.jsx
│           ├── QuickCreateBar.jsx
│           ├── RippleGraphPanel.jsx     # Upgraded Relate 3D/2D graph + lineage inspector
│           ├── RouteMapPanel.jsx
│           ├── ThreeDVisual.jsx
│           └── TopControlDeck.jsx
├── quant/
│   ├── app.py                           # FastAPI ML/OR sidecar (:8010)
│   └── requirements.txt
├── server/
│   ├── .env.example
│   ├── package.json
│   ├── src/
│   │   ├── app.js                       # Express app + DB/Relate bootstrap
│   │   ├── index.js                     # Persistent server (:5050) + graceful shutdown
│   │   ├── config/
│   │   │   ├── blobStore.js
│   │   │   └── db.js
│   │   ├── middleware/
│   │   │   └── rbac.js
│   │   ├── models/
│   │   │   └── index.js                 # 23 Mongoose/hybrid models + GraphSyncOutbox
│   │   ├── routes/
│   │   │   └── api.js                   # REST, SSE, NL chat, & Graph API endpoints
│   │   ├── seed/
│   │   │   ├── seedData.js
│   │   │   └── seedRunner.js
│   │   ├── services/
│   │   │   ├── geminiService.js
│   │   │   ├── graphSyncService.js      # MongoDB <-> Relate outbox & reconciliation
│   │   │   ├── orchestrator.js          # 6-agent pipeline with Relate shared context
│   │   │   ├── quantClient.js
│   │   │   ├── relateGraphService.js    # @relate/relate lifecycle, constraints & Cypher
│   │   │   └── routeMapService.js
│   │   └── utils/
│   │       └── telemetry.js
│   └── tests/
│       ├── graphSyncAndAgents.test.js   # Sync, outbox recovery, 6 agents, & API tests
│       └── relateGraphService.test.js   # Relate dir persistence, constraints & restart test
├── .gitignore
├── package.json
├── README.md
├── Start-App.bat
├── Stop-App.bat
└── vercel.json
```

---

## G. Installation and Setup

### Prerequisites
- **Node.js** `>= 18` (tested with Node `v24.14.0`)
- **Python** `3.10+`
- **MongoDB** running locally (`mongodb://127.0.0.1:27017`) or MongoDB Atlas

### Windows CMD / PowerShell Setup
```powershell
# 1. Install backend dependencies (includes @relate/relate native bindings)
cd server
npm install

# 2. Configure environment
copy .env.example .env

# 3. Install frontend dependencies
cd ..\client
npm install

# 4. Install Python Quant sidecar dependencies
cd ..\quant
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
```

---

## H. Environment Variables

Configure `server/.env` (never commit real secrets):

| Variable | Required | Default / Example | Description |
| --- | --- | --- | --- |
| `PORT` | Optional | `5050` | Express server port |
| `MONGODB_URI` | Required (or Blob fallback) | `mongodb://127.0.0.1:27017/cs01_enterprise_ops` | MongoDB connection string |
| `RELATE_DB_PATH` | Optional | `./data/synaptra-graph` | Persistent local directory for Relate WAL & checkpoints |
| `QUANT_URL` | Optional | `http://127.0.0.1:8010` | Python FastAPI Quant sidecar base URL |
| `JWT_SECRET` | Required in prod | `change-me-in-production` | Secret for signing JWT session tokens |
| `DEMO_MODE` | Optional | `true` | Enables `/api/auth/demo-switch` role switcher |
| `GEMINI_API_KEY` | Optional | *(blank)* | Google Gemini API key (blank runs deterministic fallback) |
| `GEMINI_MODEL` | Optional | `gemini-3.5-flash-lite` | Gemini model ID |
| `BLOB_READ_WRITE_TOKEN` | Optional | *(unset)* | Vercel Blob token when running without MongoDB |
| `FORCE_BLOB_DB` | Optional | `false` | Forces Vercel Blob JSON storage mode |

---

## I. Running the Project

Run all three services in separate terminals (or double-click `Start-App.bat` on Windows):

```powershell
# Terminal 1: Python Quant Sidecar (:8010)
cd quant && .\.venv\Scripts\python -m uvicorn app:app --host 127.0.0.1 --port 8010

# Terminal 2: Express Control Tower + Embedded Relate (:5050)
cd server && npm start

# Terminal 3: React + Vite Frontend (:5175)
cd client && npm run dev
```

Open `http://127.0.0.1:5175` (or `http://localhost:5175`).

### Running Tests
```powershell
cd server
npm test
```

---

## J. Graph API Documentation

All graph endpoints require `Authorization: Bearer <jwt>` (`requireAuth`) and `graph:read` permission (`requirePermission('graph:read')`), except `/api/admin/graph/rebuild` which requires `admin:reset`.

| Method | Endpoint | Parameters | Description |
| --- | --- | --- | --- |
| `GET` | `/api/graph/health` | — | Relate store status, constraints count, node/relationship counts, outbox metrics |
| `GET` | `/api/graph/overview` | — | Node counts by label, relationship counts by type, outbox status |
| `GET` | `/api/graph/orders/:orderId` | `:orderId` | Complete order context (materials, excluded vendors, recommendations, deliveries, tasks, lineage) |
| `GET` | `/api/graph/orders/:orderId/lineage` | `:orderId`, `limit` (1–100) | DecisionPassport, Approvals, Recommendations, and Vendor exclusions |
| `GET` | `/api/graph/vendors/:vendorId` | `:vendorId`, `limit` (1–100) | Supplied materials, active allocations, rejection history, payments |
| `GET` | `/api/graph/materials/:materialId` | `:materialId`, `limit` (1–100) | Dependent products, competing open orders, contention stock, suppliers |
| `GET` | `/api/graph/vehicles/:vehicleId` | `:vehicleId`, `limit` (1–100) | Vehicle details, active delivery commitments, conflict detection |
| `GET` | `/api/graph/workflows/:orderId` | `:orderId`, `limit` (1–100) | WorkflowTask chain, `DEPENDS_ON` edges, department ownership |
| `GET` | `/api/graph` | `triggerType` (`order`\|`vendor`\|`material`\|`vehicle`\|`task`), `triggerId`, `delayDays`, `limit` (1–100) | Bounded multi-hop ripple impact subgraph & severity scores |
| `POST` | `/api/admin/graph/rebuild` | — (`admin:reset`) | Full idempotent graph rebuild from MongoDB |

Example `GET /api/graph/health` response:
```json
{
  "status": "ok",
  "engine": "@relate/relate",
  "storageType": "directory",
  "dbPath": "C:\\Users\\shiva\\Desktop\\SYNAPTRA\\server\\data\\synaptra-graph",
  "initialized": true,
  "singleWriter": true,
  "constraintsCount": 13,
  "nodeCount": 52,
  "relationshipCount": 94,
  "lastBookmark": "relate:4",
  "outbox": { "pending": 0, "failed": 0, "done": 12, "recentErrors": [] }
}
```

---

## K. Graph Database Operations

- **Initialization**: `initRelateGraph()` opens `Database.open(RELATE_DB_PATH)` (directory layout), creates dedicated `writeConn` and `readConn`, applies 13 `CREATE CONSTRAINT ... IF NOT EXISTS ... IS UNIQUE` statements, and checkpoints.
- **Synchronization**: Incremental mutations call `syncGraphEntity(type, id)` which logs a `GraphSyncOutbox` event in MongoDB and runs an idempotent `MERGE` transaction inside `withWriteLock`.
- **Checkpointing & Persistence**: `checkpointRelateGraph()` and `closeRelateGraph()` (invoked on `SIGINT`/`SIGTERM` in `server/src/index.js`) flush the WAL and release the single-writer lock cleanly.
- **Recovery & Rebuild**: On startup (`ensureInitialized()`), if the graph is empty it runs `rebuildGraphFromMongo()`, and otherwise replays any pending/failed `GraphSyncOutbox` records via `processPendingGraphOutbox()`.

---

## L. Testing

Executed command:
```powershell
cd server
npm test
```

Verified coverage (`6/6` passing):
- **`server/tests/relateGraphService.test.js`**: Rejects `:memory:`, creates directory store + 13 uniqueness constraints, verifies parameterized CRUD, enforces duplicate `CREATE` rejection, tests explicit transaction rollback, verifies concurrent write serialization, checkpoints, closes, and reopens in a **fresh child Node.js process** to verify persistence across restarts.
- **`server/tests/graphSyncAndAgents.test.js`**: Tests repeatable `rebuildGraphFromMongo()`, incremental update/delete sync, simulated Relate outage -> `GraphSyncOutbox` failure logging -> `processPendingGraphOutbox()` recovery, all 6 agents' shared graph context across low-risk auto-completion + HITL approval + reject self-recovery, and HTTP auth (`401`), RBAC (`403`), validation (`400`), and bounded responses (`200`).

Untested in this workspace:
- `client/` production build (`vite build`) and browser UI rendering could not be executed because `client/node_modules` is not installed in this workspace.
- Live Gemini LLM calls and live Python Quant sidecar calls were not executed during the isolated test run (tests ran with `GEMINI_API_KEY=""` and `QUANT_URL` pointed to an offline test port to exercise deterministic fallbacks).

---

## M. Deployment Architecture

- **Frontend**: Deploy `client/dist` as static assets on **Vercel**, proxying `/api/*` to the persistent backend URL.
- **Backend + Embedded Relate**: Deploy `server/` on a **single-instance persistent Node.js host** (e.g., Render Web Service + Persistent Disk, Railway + Volume, Fly.io + Volume, or a VM) with `RELATE_DB_PATH` pointing to the mounted persistent volume.
- **Single-Writer Limitation**: Embedded Relate allows **only one writable process** per directory store. Do not run multiple horizontal replicas or PM2 cluster workers against the same `RELATE_DB_PATH`, and do not treat Vercel Serverless `/tmp` as persistent graph storage.
- **MongoDB & Quant**: Host MongoDB on **MongoDB Atlas** and run `quant/app.py` on the persistent host/private network (`QUANT_URL`).
- *(Note: Cloud deployment has not been performed from this workspace.)*

---

## N. Security

- JWT authentication (`requireAuth`) and role permissions (`requirePermission`) gate all `/api/graph/*` and `/api/admin/graph/*` routes.
- All Cypher statements use parameterized `$variables` (zero string interpolation of user input).
- No unrestricted public Cypher execution endpoint is exposed.
- Graph traversals use bounded path depths (`*1..2` / `*1..3`) and clamped `limit` (`1..100`).
- Relate runs embedded in-process with no external database port exposed.

---

## O. Limitations and Future Scope

- **Single-Writer Process Model**: Scaling Express horizontally across multiple writable instances is not supported with embedded Relate.
- **Single-Shortage Procurement**: `runOrderPipeline` in `server/src/services/orchestrator.js` still processes `shortages[0]` per run (preserved existing business logic).
- **Synthetic Data**: `DemandHistory` and `DeliveryHistory` are deterministically generated (`seed=42`) for demonstration.
- **Client Dependencies**: `client/node_modules` was not installed in this workspace, so frontend runtime/UI rendering was not executed here.

---

## P. Hackathon Submission Summary

- **Problem**: Enterprise operations agents lack shared persistent memory across orders, suppliers, inventory, vehicles, finances, and workflow tasks.
- **Solution**: Embedded **Relate (`@relate/relate`)** as a persistent openCypher shared-context layer synchronized with MongoDB via a durable outbox.
- **Innovation**: All six specialized agents read cross-order contention, vendor rejection/payment exposure, vehicle commitments, workflow dependencies, and decision lineage directly from Relate while preserving deterministic OR/ML math and Gemini structured reasoning.
- **Technical Impact**: Eliminates stateless per-request graph reconstruction, enforces 13 schema uniqueness constraints, persists decision lineage across restarts, and upgrades the 3D/2D Ripple Graph UI with live Cypher entity inspection.
