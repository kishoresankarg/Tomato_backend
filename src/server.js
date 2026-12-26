const http = require('http');
const config = require('./config/env');
const logger = require('./config/logger');
const { pingDb, closeDb } = require('./config/db');
const { pingRedis, closeRedis } = require('./config/redis');
const { createApp } = require('./app');
const { runMigrations } = require('../scripts/migrate');
const { startWorkers, stopWorkers } = require('./workers/dispatchWorker');
const { closeQueues } = require('./services/dispatchQueue');

async function start() {
  await pingDb();
  await pingRedis();

  if (config.AUTO_MIGRATE) {
    await runMigrations();
  }

  if (config.START_WORKERS) {
    startWorkers();
  }

  const app = createApp();
  const server = http.createServer(app);

  server.listen(config.PORT, () => {
    logger.info('Tomato Live backend listening', {
      port: config.PORT,
      docsUrl: `http://localhost:${config.PORT}/docs`,
      evalHooksEnabled: config.ENABLE_EVAL_HOOKS,
      workersEnabled: config.START_WORKERS,
    });
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down gracefully', { signal });

    server.close(() => {
      logger.info('HTTP server closed');
    });

    await stopWorkers();
    await closeQueues();
    await closeRedis();
    await closeDb();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch((err) => {
  logger.error('Failed to start server', { error: err.message, stack: err.stack });
  process.exit(1);
});
