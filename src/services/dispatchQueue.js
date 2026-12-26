const { Queue } = require('bullmq');
const { createBullMQConnectionOptions } = require('../config/redis');
const config = require('../config/env');
const logger = require('../config/logger');

const DISPATCH_QUEUE_NAME = 'dispatch-orders';
const TIMEOUT_QUEUE_NAME = 'offer-timeouts';

let dispatchQueue = null;
let timeoutQueue = null;

function getDispatchQueue() {
  if (!dispatchQueue) {
    dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
      connection: createBullMQConnectionOptions(),
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: 100,
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 1000,
        },
      },
    });
  }
  return dispatchQueue;
}

function getTimeoutQueue() {
  if (!timeoutQueue) {
    timeoutQueue = new Queue(TIMEOUT_QUEUE_NAME, {
      connection: createBullMQConnectionOptions(),
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: 100,
        attempts: 3,
        backoff: {
          type: 'fixed',
          delay: 500,
        },
      },
    });
  }
  return timeoutQueue;
}

/**
 * Enqueues an async dispatch job for an order. Never runs dispatch inside HTTP handler.
 */
async function enqueueOrderDispatch(orderId, { delayMs = 0, retryCount = 0, reason = 'ready' } = {}) {
  const queue = getDispatchQueue();
  const jobId =
    reason === 'ready' && retryCount === 0
      ? `dispatch-${orderId}`
      : `dispatch-${orderId}-${reason}-${retryCount}-${Date.now()}`;

  const job = await queue.add(
    'dispatch-order',
    { orderId, retryCount, reason },
    {
      jobId,
      delay: delayMs,
    }
  );
  return job;
}

/**
 * Schedules a delayed offer-expiration job (default 30 seconds).
 */
async function scheduleOfferTimeout(offerId, orderId, timeoutMs = config.OFFER_TIMEOUT_MS) {
  const queue = getTimeoutQueue();
  const job = await queue.add(
    'offer-timeout',
    { offerId, orderId },
    {
      jobId: `timeout-${offerId}`,
      delay: timeoutMs,
    }
  );
  return job;
}

async function cancelOfferTimeout(offerId) {
  let timer;
  try {
    const queue = getTimeoutQueue();
    const job = await Promise.race([
      queue.getJob(`timeout-${offerId}`),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('cancelOfferTimeout timed out')), 1000);
        if (timer.unref) timer.unref();
      }),
    ]);
    if (job) {
      await job.remove();
    }
  } catch (err) {
    // Non-fatal: timeout worker re-checks DB state atomically anyway
    logger.warn('Could not remove offer timeout job', { offerId, error: err.message });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function closeQueues() {
  const queues = [dispatchQueue, timeoutQueue].filter(Boolean);
  dispatchQueue = null;
  timeoutQueue = null;
  await Promise.all(queues.map((q) => q.close().catch(() => {})));
}

module.exports = {
  DISPATCH_QUEUE_NAME,
  TIMEOUT_QUEUE_NAME,
  getDispatchQueue,
  getTimeoutQueue,
  enqueueOrderDispatch,
  scheduleOfferTimeout,
  cancelOfferTimeout,
  closeQueues,
};
