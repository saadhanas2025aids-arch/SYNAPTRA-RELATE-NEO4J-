import app, { ensureInitialized } from './app.js';
import { closeRelateGraph } from './services/relateGraphService.js';

const PORT = Number(process.env.PORT || 5050);

async function bootstrap() {
  await ensureInitialized({ trainQuant: true });
  const server = app.listen(PORT, '127.0.0.1', () => {
    console.log(`[Server] CS-01 Express Control Tower running on http://127.0.0.1:${PORT}`);
  });

  const shutdown = (signal) => {
    console.log(`[Server] Received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      try {
        await closeRelateGraph();
        console.log('[Relate] Graph store closed cleanly.');
      } catch (err) {
        console.error('[Relate] Shutdown close error:', err);
      } finally {
        process.exit(0);
      }
    });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  console.error('[Bootstrap Failed]', err);
  process.exit(1);
});
