const { Worker } = require('bullmq');
const config = require('../config/env');
const { createBullMQConnectionOptions } = require('../config/redis');
const { DISPATCH_QUEUE_NAME, TIMEOUT_QUEUE_NAME } = require('../services/dispatchQueue');
const { dispatchNextOffer, expireOffer } = require('../services/dispatchService');
const { sweepOfflineRiders } = require('../services/locationService');
const {
  relayPendingOutboxEvents,
  reconcileStalePendingOffers,
  reconcileOrphanReadyOrders,
} = require('../services/outboxService');
const logger = require('../config/logger');

let dispatchWorker = null;
let timeoutWorker = null;
let sweepInterval = null;
let outboxInterval = null;
let reconcileInterval = null;

function runRecoverySweep() {
  return Promise.all([
    relayPendingOutboxEvents().catch((err) => {
      logger.warn('Outbox relay tick failed', { error: err.message });
    }),
    reconcileStalePendingOffers().catch((err) => {
      logger.warn('Stale offer reconciliation failed', { error: err.message });
    }),
    reconcileOrphanReadyOrders().catch((err) => {
      logger.warn('Orphan READY order reconciliation failed', { error: err.message });
    }),
  ]);
}

function startWorkers() {
  if (dispatchWorker || timeoutWorker) {
    return { dispatchWorker, timeoutWorker };
  }

  const workerConcurrency = config.WORKER_CONCURRENCY;

  dispatchWorker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      const { orderId, retryCount = 0 } = job.data;
      return dispatchNextOffer(orderId, { retryCount });
    },
    {
      connection: createBullMQConnectionOptions(),
      concurrency: workerConcurrency,
    }
  );

  timeoutWorker = new Worker(
    TIMEOUT_QUEUE_NAME,
    async (job) => {
      const { offerId, orderId } = job.data;
      return expireOffer(offerId, orderId);
    },
    {
      connection: createBullMQConnectionOptions(),
      concurrency: workerConcurrency,
    }
  );

  dispatchWorker.on('failed', (job, err) => {
    logger.error('Dispatch worker job failed', {
      jobId: job?.id,
      data: job?.data,
      error: err.message,
    });
  });

  timeoutWorker.on('failed', (job, err) => {
    logger.error('Timeout worker job failed', {
      jobId: job?.id,
      data: job?.data,
      error: err.message,
    });
  });

  // Immediately recover any pending outbox rows, expired offers, or orphan READY
  // orders on startup (e.g. after Render free-tier cold start or Redis wipe).
  runRecoverySweep().catch(() => {});

  sweepInterval = setInterval(() => {
    sweepOfflineRiders().catch((err) => {
      logger.warn('Offline rider sweep failed', { error: err.message });
    });
  }, 15000);
  if (sweepInterval.unref) sweepInterval.unref();

  outboxInterval = setInterval(() => {
    relayPendingOutboxEvents().catch((err) => {
      logger.warn('Outbox relay tick failed', { error: err.message });
    });
  }, config.OUTBOX_POLL_MS);
  if (outboxInterval.unref) outboxInterval.unref();

  reconcileInterval = setInterval(() => {
    reconcileStalePendingOffers().catch((err) => {
      logger.warn('Stale offer reconciliation failed', { error: err.message });
    });
    reconcileOrphanReadyOrders().catch((err) => {
      logger.warn('Orphan READY order reconciliation failed', { error: err.message });
    });
  }, 10000);
  if (reconcileInterval.unref) reconcileInterval.unref();

  logger.info('BullMQ workers, outbox relay, and Redis-loss reconcilers started', {
    concurrency: workerConcurrency,
  });
  return { dispatchWorker, timeoutWorker };
}

async function stopWorkers() {
  for (const timer of [sweepInterval, outboxInterval, reconcileInterval]) {
    if (timer) clearInterval(timer);
  }
  sweepInterval = null;
  outboxInterval = null;
  reconcileInterval = null;

  const workers = [dispatchWorker, timeoutWorker].filter(Boolean);
  dispatchWorker = null;
  timeoutWorker = null;
  await Promise.all(workers.map((w) => w.close().catch(() => {})));
}

module.exports = { startWorkers, stopWorkers, runRecoverySweep };
