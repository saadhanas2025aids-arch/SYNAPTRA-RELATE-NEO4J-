import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { connectDB } from './config/db.js';
import { isBlobDbActive, syncBlobState } from './config/blobStore.js';
import apiRouter from './routes/api.js';
import { DeliveryHistory, Order, Vendor } from './models/index.js';
import { resetAndSeedDatabase } from './seed/seedData.js';
import { trainDelayModel } from './services/quantClient.js';
import { getRelateHealth, initRelateGraph } from './services/relateGraphService.js';
import { processPendingGraphOutbox, rebuildGraphFromMongo } from './services/graphSyncService.js';

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'cs01-enterprise-ops-server',
    storageMode: isBlobDbActive() ? 'vercel-blob' : 'mongodb',
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
  });
});
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'cs01-enterprise-ops-server',
    storageMode: isBlobDbActive() ? 'vercel-blob' : 'mongodb',
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
  });
});

app.use('/api', apiRouter);

// Global error boundary (ER-5)
app.use((err, req, res, next) => {
  console.error('[Server Error]', err);
  res.status(500).json({ error: 'An internal enterprise service error occurred. Details recorded in server logs.' });
});

let initPromise = null;

export async function ensureInitialized({ trainQuant = false } = {}) {
  await connectDB();
  if (!initPromise) {
    initPromise = (async () => {
      const relateInfo = await initRelateGraph();
      console.log(`[Relate] Graph store ready (${relateInfo.dbPath}, constraints=${relateInfo.constraintsCount})`);
      const orderCount = await Order.countDocuments();
      if (orderCount === 0) {
        console.log('[Bootstrap] Empty database detected — running deterministic seed...');
        await resetAndSeedDatabase();
      }
      const graphHealth = await getRelateHealth();
      if (graphHealth.nodeCount === 0) {
        const stats = await rebuildGraphFromMongo();
        console.log(`[Relate] Hydrated graph from MongoDB (${stats.orders} orders, ${stats.vendors} vendors, ${stats.materials} materials)`);
      } else {
        const outboxRes = await processPendingGraphOutbox({ force: true });
        if (outboxRes.processed > 0) {
          console.log(`[Relate] Replayed ${outboxRes.succeeded}/${outboxRes.processed} pending outbox sync job(s)`);
        }
      }
      if (trainQuant) {
        setTimeout(async () => {
          const [deliveries, vendors] = await Promise.all([DeliveryHistory.find({}).lean(), Vendor.find({}).lean()]);
          const metrics = await trainDelayModel(deliveries, vendors);
          if (metrics) {
            console.log(`[Quant] Delay Classifier ready (AUC=${metrics.auc}, Acc=${metrics.accuracy})`);
          }
        }, 2000);
      }
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
  if (isBlobDbActive()) {
    await syncBlobState();
  }
}

export default app;
