const request = require('supertest');
const config = require('../src/config/env');
const { getPool, closeDb } = require('../src/config/db');
const { getRedisClient, closeRedis } = require('../src/config/redis');
const { runMigrations } = require('../scripts/migrate');
const { signWebhookPayload } = require('../src/utils/crypto');
const { clearRiderLocations } = require('../src/services/locationService');
const { closeQueues, getDispatchQueue, getTimeoutQueue } = require('../src/services/dispatchQueue');
const { resetRealtimeState } = require('../src/services/realtimeService');

async function resetDatabase() {
  const pool = getPool();
  await pool.query('SET FOREIGN_KEY_CHECKS = 0');
  const tables = [
    'outbox_events',
    'payment_events',
    'dispatch_offers',
    'order_status_history',
    'orders',
    'riders',
    'restaurants',
    'users',
  ];
  for (const table of tables) {
    await pool.query(`TRUNCATE TABLE ${table}`);
  }
  await pool.query('SET FOREIGN_KEY_CHECKS = 1');
}

async function resetRedis() {
  const redis = getRedisClient();
  await clearRiderLocations();
  const keys = await redis.keys('rider:online_sync:*');
  if (keys.length > 0) {
    await redis.del(...keys);
  }
  const rlKeys = await redis.keys('ratelimit:*');
  if (rlKeys.length > 0) {
    await redis.del(...rlKeys);
  }
  await getDispatchQueue().obliterate({ force: true }).catch(() => {});
  await getTimeoutQueue().obliterate({ force: true }).catch(() => {});
}

async function setupSuite() {
  await runMigrations();
  await resetDatabase();
  await resetRedis();
}

async function teardownSuite() {
  await closeQueues();
  resetRealtimeState();
  await closeRedis();
  await closeDb();
}

async function seedActors(app, options = {}) {
  const res = await request(app)
    .post('/api/eval/actors')
    .send({
      riders: options.riders ?? 2,
      restaurants: options.restaurants ?? 1,
      customers: options.customers ?? 1,
      near: options.near ?? { lat: 12.9716, lng: 77.5946 },
      rider_capacity: options.rider_capacity ?? 2,
    });
  if (res.status !== 201) {
    throw new Error(`Failed to seed actors: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body;
}

async function createAndPayOrder(app, { customer, restaurant, key, total = 25, dropoff }) {
  const createRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customer.token}`)
    .set('Idempotency-Key', key || `key-${Date.now()}-${Math.random()}`)
    .send({
      restaurant_id: restaurant.id,
      items: [{ name: 'Test Dish', quantity: 1, price: total }],
      dropoff: dropoff || { lat: 12.9816, lng: 77.6046 },
    });

  if (createRes.status !== 201 && createRes.status !== 200) {
    throw new Error(`Order create failed: ${createRes.status} ${JSON.stringify(createRes.body)}`);
  }
  const order = createRes.body;

  const eventBody = JSON.stringify({
    id: `evt_pay_${order.id}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
  const ts = Math.floor(Date.now() / 1000);
  const sig = signWebhookPayload(config.PAYMENT_WEBHOOK_SECRET, ts, eventBody);

  const payRes = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', `t=${ts},v1=${sig}`)
    .send(eventBody);

  if (payRes.status !== 200) {
    throw new Error(`Webhook failed: ${payRes.status} ${JSON.stringify(payRes.body)}`);
  }

  return order;
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastResult;
  while (Date.now() < deadline) {
    lastResult = await fn();
    if (lastResult) return lastResult;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return lastResult;
}

module.exports = {
  resetDatabase,
  resetRedis,
  setupSuite,
  teardownSuite,
  seedActors,
  createAndPayOrder,
  waitFor,
};
