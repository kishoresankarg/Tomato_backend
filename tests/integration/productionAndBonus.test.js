const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const config = require('../../src/config/env');
const { createApp } = require('../../src/app');
const { query, withTransaction } = require('../../src/config/db');
const { signWebhookPayload } = require('../../src/utils/crypto');
const { calculateBatchCompatibility } = require('../../src/utils/geo');
const {
  insertOutboxEvent,
  relayPendingOutboxEvents,
  reconcileStalePendingOffers,
  reconcileOrphanReadyOrders,
} = require('../../src/services/outboxService');
const { resolveRedisConnection, getRedisClient } = require('../../src/config/redis');
const { dispatchNextOffer } = require('../../src/services/dispatchService');
const { createRateLimiter } = require('../../src/middleware/rateLimit');
const { startWorkers, stopWorkers } = require('../../src/workers/dispatchWorker');
const {
  setupSuite,
  teardownSuite,
  resetDatabase,
  resetRedis,
  seedActors,
  createAndPayOrder,
  waitFor,
} = require('../helpers');

describe('Production hardening & bonus features (outbox, rate limit, batching, surge, JWT)', () => {
  let app;

  beforeAll(async () => {
    await setupSuite();
    app = createApp();
    startWorkers();
  });

  beforeEach(async () => {
    await resetDatabase();
    await resetRedis();
  });

  afterAll(async () => {
    await stopWorkers();
    await teardownSuite();
  });

  test('transactional outbox recovers dispatch after simulated crash between DB commit and BullMQ enqueue', async () => {
    const { riders, restaurants, customers } = await seedActors(app, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      rider_capacity: 2,
    });
    const rider = riders[0];

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 12.9717, lng: 77.5947 });

    const order = await createAndPayOrder(app, {
      customer: customers[0],
      restaurant: restaurants[0],
      key: 'outbox-crash-test',
    });

    // Simulate commit to READY + outbox PENDING row WITHOUT calling BullMQ fast path
    const outboxId = await withTransaction(async (conn) => {
      await conn.execute(
        `UPDATE orders SET status = 'READY', ready_at = UTC_TIMESTAMP(3), dispatch_status = 'UNASSIGNED' WHERE id = ?`,
        [order.id]
      );
      return insertOutboxEvent(conn, {
        eventType: 'DISPATCH_ORDER',
        aggregateId: order.id,
        payload: { reason: 'crash_recovery_test', retryCount: 0 },
      });
    });

    const relayResult = await relayPendingOutboxEvents(10);
    expect(relayResult.published).toBeGreaterThanOrEqual(1);

    const [outboxRow] = await query(`SELECT status, published_at FROM outbox_events WHERE id = ?`, [outboxId]);
    expect(outboxRow.status).toBe('PUBLISHED');
    expect(outboxRow.published_at).toBeTruthy();

    // BullMQ worker dispatches the recovered order
    const offers = await waitFor(async () => {
      const res = await request(app)
        .get(`/api/riders/${rider.id}/offers`)
        .set('Authorization', `Bearer ${rider.token}`);
      return res.body.offers && res.body.offers.length > 0 ? res.body.offers : null;
    });
    expect(offers).toBeTruthy();
    expect(offers[0].order_id).toBe(order.id);
  });

  test('stale offer reconciler expires lost timeout jobs and re-dispatches next rider', async () => {
    const { riders, restaurants, customers } = await seedActors(app, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      rider_capacity: 2,
    });
    const [r1, r2] = riders;

    await request(app)
      .post(`/api/riders/${r2.id}/location`)
      .set('Authorization', `Bearer ${r2.token}`)
      .send({ lat: 12.972, lng: 77.595 });

    const order = await createAndPayOrder(app, {
      customer: customers[0],
      restaurant: restaurants[0],
      key: 'stale-reconcile-test',
    });
    await query(
      `UPDATE orders SET status = 'READY', ready_at = UTC_TIMESTAMP(3), dispatch_status = 'OFFERING' WHERE id = ?`,
      [order.id]
    );

    // Insert an expired PENDING offer with no BullMQ timeout job
    const lostOfferId = crypto.randomUUID();
    await query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, attempt_number, offered_at, expires_at)
       VALUES (?, ?, ?, 'PENDING', 0.2, 1, DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 40 SECOND), DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 10 SECOND))`,
      [lostOfferId, order.id, r1.id]
    );

    const recovered = await reconcileStalePendingOffers(10);
    expect(recovered).toBe(1);

    const [oldOffer] = await query(`SELECT status FROM dispatch_offers WHERE id = ?`, [lostOfferId]);
    expect(oldOffer.status).toBe('EXPIRED');

    const nextOffers = await waitFor(async () => {
      const res = await request(app)
        .get(`/api/riders/${r2.id}/offers`)
        .set('Authorization', `Bearer ${r2.token}`);
      return res.body.offers && res.body.offers.length > 0 ? res.body.offers : null;
    });
    expect(nextOffers).toBeTruthy();
    expect(nextOffers[0].order_id).toBe(order.id);
  });

  test('Redis rate limiter enforces 429 RATE_LIMIT_EXCEEDED and Retry-After header', async () => {
    const express = require('express');
    const miniApp = express();
    const { errorHandler } = require('../../src/middleware/errorHandler');
    miniApp.get(
      '/limited',
      createRateLimiter({ bucket: 'test-tight', maxRequests: 2, windowSeconds: 60, keyFn: () => 'client-1' }),
      (_req, res) => res.status(200).json({ ok: true })
    );
    miniApp.use(errorHandler);

    const r1 = await request(miniApp).get('/limited');
    expect(r1.status).toBe(200);
    expect(r1.headers['x-ratelimit-remaining']).toBe('1');

    const r2 = await request(miniApp).get('/limited');
    expect(r2.status).toBe(200);
    expect(r2.headers['x-ratelimit-remaining']).toBe('0');

    const r3 = await request(miniApp).get('/limited');
    expect(r3.status).toBe(429);
    expect(r3.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(Number(r3.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });

  test('Redis rate limiter isolates distinct authenticated users behind the same IP', async () => {
    const express = require('express');
    const { signToken } = require('../../src/utils/jwt');
    const { errorHandler } = require('../../src/middleware/errorHandler');
    const miniApp = express();
    miniApp.get(
      '/per-user',
      createRateLimiter({ bucket: 'test-per-user', maxRequests: 1, windowSeconds: 60 }),
      (_req, res) => res.status(200).json({ ok: true })
    );
    miniApp.use(errorHandler);

    const tokenA = signToken({ sub: 'user-a', role: 'customer', email: 'a@tomato.test' });
    const tokenB = signToken({ sub: 'user-b', role: 'customer', email: 'b@tomato.test' });

    const a1 = await request(miniApp).get('/per-user').set('Authorization', `Bearer ${tokenA}`);
    expect(a1.status).toBe(200);
    const a2 = await request(miniApp).get('/per-user').set('Authorization', `Bearer ${tokenA}`);
    expect(a2.status).toBe(429);

    // Different user on same IP still gets its own full quota
    const b1 = await request(miniApp).get('/per-user').set('Authorization', `Bearer ${tokenB}`);
    expect(b1.status).toBe(200);
  });

  test('route-compatible order batching batches nearby same-direction order and rejects far detour', async () => {
    const { riders, restaurants, customers } = await seedActors(app, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });
    const rider = riders[0];
    const rest = restaurants[0];
    const cust = customers[0];

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 12.9717, lng: 77.5947 });

    const order1 = await createAndPayOrder(app, {
      customer: cust,
      restaurant: rest,
      key: 'batch-1',
      dropoff: { lat: 12.985, lng: 77.605 },
    });
    await query(
      `UPDATE orders SET status = 'PICKED_UP', rider_id = ?, dispatch_status = 'ASSIGNED' WHERE id = ?`,
      [rider.id, order1.id]
    );
    await query(`UPDATE riders SET active_orders_count = 1 WHERE id = ?`, [rider.id]);

    // Compatible second order (same restaurant, dropoff along same route)
    const order2 = await createAndPayOrder(app, {
      customer: cust,
      restaurant: rest,
      key: 'batch-2',
      dropoff: { lat: 12.987, lng: 77.607 },
    });
    await query(`UPDATE orders SET status = 'READY', ready_at = UTC_TIMESTAMP(3) WHERE id = ?`, [order2.id]);

    const res2 = await dispatchNextOffer(order2.id);
    expect(res2.action).toBe('offered');
    expect(res2.offer.offer_type).toBe('BATCH');
    expect(Number(res2.offer.detour_km)).toBeLessThanOrEqual(config.BATCH_DETOUR_MAX_KM);

    // Incompatible far-opposite order should NOT batch onto busy rider
    const compatBad = calculateBatchCompatibility({
      activeOrder: { pickup_lat: 12.9716, pickup_lng: 77.5946, dropoff_lat: 12.985, dropoff_lng: 77.605 },
      newOrder: { pickup_lat: 12.9716, pickup_lng: 77.5946, dropoff_lat: 12.92, dropoff_lng: 77.52 },
      riderLocation: { lat: 12.9717, lng: 77.5947 },
    });
    expect(compatBad.detour_km).toBeGreaterThan(config.BATCH_DETOUR_MAX_KM);
  });

  test('surge-aware assignment detects high demand/supply ratio and stamps surge multiplier on offer', async () => {
    const { riders, restaurants, customers } = await seedActors(app, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });
    const rider = riders[0];

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 12.9717, lng: 77.5947 });

    // Create 3 READY unassigned orders vs 1 online rider -> ratio 3.0 -> surge!
    const createdOrders = [];
    for (let i = 0; i < 3; i += 1) {
      const o = await createAndPayOrder(app, {
        customer: customers[0],
        restaurant: restaurants[0],
        key: `surge-ord-${i}`,
      });
      await query(
        `UPDATE orders SET status = 'READY', ready_at = UTC_TIMESTAMP(3), dispatch_status = 'UNASSIGNED' WHERE id = ?`,
        [o.id]
      );
      createdOrders.push(o);
    }

    const surgeRes = await request(app)
      .get('/api/ops/surge?lat=12.9716&lng=77.5946')
      .set('Authorization', `Bearer ${customers[0].token}`);
    expect(surgeRes.status).toBe(200);
    expect(surgeRes.body.is_surge).toBe(true);
    expect(surgeRes.body.demand_supply_ratio).toBe(3);
    expect(surgeRes.body.surge_multiplier).toBeGreaterThan(1);

    const dispatchRes = await dispatchNextOffer(createdOrders[0].id);
    expect(dispatchRes.action).toBe('offered');
    expect(Number(dispatchRes.offer.surge_multiplier)).toBeGreaterThan(1);
  });

  test('supports AUTO_ACCEPT_ON_PAYMENT=false mode (marks PAID only until restaurant accepts)', async () => {
    const prev = config.AUTO_ACCEPT_ON_PAYMENT;
    config.AUTO_ACCEPT_ON_PAYMENT = false;
    try {
      const { restaurants, customers } = await seedActors(app, {
        riders: 1,
        restaurants: 1,
        customers: 1,
      });
      const orderRes = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customers[0].token}`)
        .set('Idempotency-Key', 'manual-accept-1')
        .send({
          restaurant_id: restaurants[0].id,
          items: [{ name: 'Paneer Tikka', quantity: 1, price: 15 }],
        });
      const order = orderRes.body;

      const raw = JSON.stringify({
        id: 'evt_manual_accept_1',
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 15 },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = signWebhookPayload(config.PAYMENT_WEBHOOK_SECRET, ts, raw);

      const payRes = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', `t=${ts},v1=${sig}`)
        .send(raw);
      expect(payRes.status).toBe(200);
      expect(payRes.body.payment_status).toBe('PAID');
      expect(payRes.body.order_status).toBe('PLACED');

      const restAccept = await request(app)
        .post(`/api/orders/${order.id}/status`)
        .set('Authorization', `Bearer ${restaurants[0].token}`)
        .send({ status: 'ACCEPTED' });
      expect(restAccept.status).toBe(200);
      expect(restAccept.body.status).toBe('ACCEPTED');
    } finally {
      config.AUTO_ACCEPT_ON_PAYMENT = prev;
    }
  });

  test('rejects JWT with wrong issuer or audience', async () => {
    const { customers } = await seedActors(app, { riders: 0, restaurants: 0, customers: 1 });
    const badToken = jwt.sign(
      { sub: customers[0].id, role: 'customer', email: 'x@y.com' },
      config.JWT_SECRET,
      { algorithm: 'HS256', issuer: 'evil-issuer', audience: 'wrong-aud' }
    );
    const res = await request(app)
      .get('/api/ops/surge?lat=12.97&lng=77.59')
      .set('Authorization', `Bearer ${badToken}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  test('reconcileOrphanReadyOrders recovers from complete Redis data loss using MySQL source of truth', async () => {
    const { riders, restaurants, customers } = await seedActors(app, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });
    const rider = riders[0];

    const order = await createAndPayOrder(app, {
      customer: customers[0],
      restaurant: restaurants[0],
      key: 'redis-wipe-recovery',
    });

    // Simulate an order stuck READY in MySQL after a complete Redis wipe (no BullMQ job, no outbox, no active offer)
    await query(
      `UPDATE orders SET status = 'READY', ready_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 10 SECOND), dispatch_status = 'UNASSIGNED' WHERE id = ?`,
      [order.id]
    );

    // Wipe Redis completely (simulating Render Free Key Value restart)
    await getRedisClient().flushall();

    // Rider sends next 5s GPS ping after Redis comes back
    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 12.9717, lng: 77.5947 });

    // Recovery reconciler detects orphan READY order in MySQL and re-enqueues via outbox
    const recovered = await reconcileOrphanReadyOrders(10, 5);
    expect(recovered).toBe(1);

    const offers = await waitFor(async () => {
      const res = await request(app)
        .get(`/api/riders/${rider.id}/offers`)
        .set('Authorization', `Bearer ${rider.token}`);
      return res.body.offers && res.body.offers.length > 0 ? res.body.offers : null;
    });
    expect(offers).toBeTruthy();
    expect(offers[0].order_id).toBe(order.id);
  });

  test('resolveRedisConnection parses REDIS_URL with rediss TLS', () => {
    const prevUrl = config.REDIS_URL;
    config.REDIS_URL = 'rediss://default:secretPass@redis.example.com:6380';
    try {
      const opts = resolveRedisConnection({ maxRetriesPerRequest: null });
      expect(opts.host).toBe('redis.example.com');
      expect(opts.port).toBe(6380);
      expect(opts.password).toBe('secretPass');
      expect(opts.tls).toEqual({});
      expect(opts.maxRetriesPerRequest).toBeNull();
    } finally {
      config.REDIS_URL = prevUrl;
    }
  });
});
