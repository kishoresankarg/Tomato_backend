const { getPubClient, getSubClient } = require('../config/redis');
const logger = require('../config/logger');

const CHANNEL_PREFIX = 'order:track:';

// Map<orderId, Set<res>>
const subscribers = new Map();
let patternSubscribed = false;
let initializingPromise = null;

function orderChannel(orderId) {
  return `${CHANNEL_PREFIX}${orderId}`;
}

function sendSseEvent(res, eventName, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function ensureSubscribed() {
  if (patternSubscribed) return;
  if (initializingPromise) return initializingPromise;

  initializingPromise = (async () => {
    const sub = getSubClient();
    sub.on('pmessage', (_pattern, channel, message) => {
      if (!channel.startsWith(CHANNEL_PREFIX)) return;
      const orderId = channel.slice(CHANNEL_PREFIX.length);
      const clients = subscribers.get(orderId);
      if (!clients || clients.size === 0) return;

      let parsed;
      try {
        parsed = JSON.parse(message);
      } catch (_err) {
        return;
      }

      const eventName = parsed.event || 'update';
      const payload = parsed.data !== undefined ? parsed.data : parsed;
      for (const res of clients) {
        sendSseEvent(res, eventName, payload);
      }
    });

    await sub.psubscribe(`${CHANNEL_PREFIX}*`);
    patternSubscribed = true;
  })().finally(() => {
    initializingPromise = null;
  });

  return initializingPromise;
}

async function publishOrderEvent(orderId, eventName, data) {
  try {
    const pub = getPubClient();
    const message = JSON.stringify({
      event: eventName,
      data: {
        order_id: orderId,
        timestamp: new Date().toISOString(),
        ...data,
      },
    });
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Redis publish timed out')), 1000);
      if (timer.unref) timer.unref();
    });
    await Promise.race([pub.publish(orderChannel(orderId), message), timeout]).finally(() =>
      clearTimeout(timer)
    );
  } catch (err) {
    logger.warn('Failed to publish realtime order event', {
      orderId,
      eventName,
      error: err.message,
    });
  }
}

async function subscribeOrderStream(orderId, res) {
  await ensureSubscribed();
  if (!subscribers.has(orderId)) {
    subscribers.set(orderId, new Set());
  }
  subscribers.get(orderId).add(res);

  return () => {
    const set = subscribers.get(orderId);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) {
      subscribers.delete(orderId);
    }
  };
}

function resetRealtimeState() {
  subscribers.clear();
  patternSubscribed = false;
  initializingPromise = null;
}

module.exports = {
  CHANNEL_PREFIX,
  orderChannel,
  sendSseEvent,
  publishOrderEvent,
  subscribeOrderStream,
  ensureSubscribed,
  resetRealtimeState,
};
