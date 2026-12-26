const crypto = require('crypto');
const request = require('supertest');
const { createApp } = require('../../src/app');
const { query } = require('../../src/config/db');
const { startWorkers, stopWorkers } = require('../../src/workers/dispatchWorker');
const { dispatchNextOffer, expireOffer } = require('../../src/services/dispatchService');
const {
  setupSuite,
  teardownSuite,
  resetDatabase,
  resetRedis,
  seedActors,
  createAndPayOrder,
  waitFor,
} = require('../helpers');

describe('Async dispatch, concurrency races, capacity limits, and offer expiry', () => {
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

  test('assigns nearest rider asynchronously via BullMQ and completes full lifecycle', async () => {
    const { riders, restaurants, customers } = await seedActors(app, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });
    const [rNear, rFar] = riders;
    const restaurant = restaurants[0];
    const customer = customers[0];

    await request(app)
      .post(`/api/riders/${rNear.id}/location`)
      .set('Authorization', `Bearer ${rNear.token}`)
      .send({ lat: 12.9718, lng: 77.5948 });
    await request(app)
      .post(`/api/riders/${rFar.id}/location`)
      .set('Authorization', `Bearer ${rFar.token}`)
      .send({ lat: 12.995, lng: 77.615 });

    const order = await createAndPayOrder(app, { customer, restaurant, key: 'dispatch-1' });
    const readyRes = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    expect(readyRes.status).toBe(200);
    // Rider is NOT assigned synchronously in the HTTP request
    expect(readyRes.body.rider_id).toBeNull();

    // Wait for BullMQ worker to create offer for the NEAREST rider
    const offers = await waitFor(async () => {
      const res = await request(app)
        .get(`/api/riders/${rNear.id}/offers`)
        .set('Authorization', `Bearer ${rNear.token}`);
      return res.body.offers && res.body.offers.length > 0 ? res.body.offers : null;
    });
    expect(offers).toBeTruthy();
    expect(offers[0].order_id).toBe(order.id);
    expect(offers[0].offer_id).toBeTruthy();

    // Accept offer
    const acceptRes = await request(app)
      .post(`/api/riders/${rNear.id}/offers/${offers[0].offer_id}/accept`)
      .set('Authorization', `Bearer ${rNear.token}`);
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.order.rider_id).toBe(rNear.id);

    // Pickup -> Deliver
    const pickRes = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${rNear.token}`)
      .send({ status: 'PICKED_UP' });
    expect(pickRes.status).toBe(200);

    const delRes = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${rNear.token}`)
      .send({ status: 'DELIVERED' });
    expect(delRes.status).toBe(200);

    // Rider capacity released back to 0
    const riderRows = await query(`SELECT active_orders_count FROM riders WHERE id = ?`, [rNear.id]);
    expect(riderRows[0].active_orders_count).toBe(0);
  });

  test('prevents double assignment when two riders race to accept the same order', async () => {
    const { riders, restaurants, customers } = await seedActors(app, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      rider_capacity: 2,
    });
    const [r1, r2] = riders;
    const order = await createAndPayOrder(app, {
      customer: customers[0],
      restaurant: restaurants[0],
      key: 'race-double-assign',
    });

    // Move order directly to READY without worker auto-offer interfering
    await query(
      `UPDATE orders SET status = 'READY', ready_at = UTC_TIMESTAMP(3), dispatch_status = 'OFFERING' WHERE id = ?`,
      [order.id]
    );

    const offer1 = crypto.randomUUID();
    const offer2 = crypto.randomUUID();
    await query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, attempt_number, offered_at, expires_at)
       VALUES (?, ?, ?, 'PENDING', 0.2, 1, UTC_TIMESTAMP(3), DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 30 SECOND)),
              (?, ?, ?, 'PENDING', 0.3, 2, UTC_TIMESTAMP(3), DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 30 SECOND))`,
      [offer1, order.id, r1.id, offer2, order.id, r2.id]
    );

    // Fire both accepts concurrently
    const [res1, res2] = await Promise.all([
      request(app)
        .post(`/api/riders/${r1.id}/offers/${offer1}/accept`)
        .set('Authorization', `Bearer ${r1.token}`),
      request(app)
        .post(`/api/riders/${r2.id}/offers/${offer2}/accept`)
        .set('Authorization', `Bearer ${r2.token}`),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const orderRows = await query(`SELECT rider_id FROM orders WHERE id = ?`, [order.id]);
    expect([r1.id, r2.id]).toContain(orderRows[0].rider_id);

    const acceptedOffers = await query(
      `SELECT id FROM dispatch_offers WHERE order_id = ? AND status = 'ACCEPTED'`,
      [order.id]
    );
    expect(acceptedOffers).toHaveLength(1);
  });

  test('enforces rider carrying capacity under concurrent accepts for different orders', async () => {
    const { riders, restaurants, customers } = await seedActors(app, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      rider_capacity: 1,
    });
    const rider = riders[0];
    const orderA = await createAndPayOrder(app, {
      customer: customers[0],
      restaurant: restaurants[0],
      key: 'cap-order-a',
    });
    const orderB = await createAndPayOrder(app, {
      customer: customers[0],
      restaurant: restaurants[0],
      key: 'cap-order-b',
    });

    await query(
      `UPDATE orders SET status = 'READY', ready_at = UTC_TIMESTAMP(3), dispatch_status = 'OFFERING' WHERE id IN (?, ?)`,
      [orderA.id, orderB.id]
    );

    const offerA = crypto.randomUUID();
    const offerB = crypto.randomUUID();
    await query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, distance_km, attempt_number, offered_at, expires_at)
       VALUES (?, ?, ?, 'PENDING', 0.2, 1, UTC_TIMESTAMP(3), DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 30 SECOND)),
              (?, ?, ?, 'PENDING', 0.2, 1, UTC_TIMESTAMP(3), DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 30 SECOND))`,
      [offerA, orderA.id, rider.id, offerB, orderB.id, rider.id]
    );

    const [resA, resB] = await Promise.all([
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offerA}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offerB}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
    ]);

    expect([resA.status, resB.status].sort()).toEqual([200, 409]);
    const riderRows = await query(`SELECT active_orders_count, capacity FROM riders WHERE id = ?`, [rider.id]);
    expect(riderRows[0].active_orders_count).toBe(1);
    expect(riderRows[0].capacity).toBe(1);
  });

  test('rejects late accept after timeout (410) and re-offers to the next nearest rider', async () => {
    const { riders, restaurants, customers } = await seedActors(app, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      rider_capacity: 2,
    });
    const [r1, r2] = riders;

    await request(app)
      .post(`/api/riders/${r1.id}/location`)
      .set('Authorization', `Bearer ${r1.token}`)
      .send({ lat: 12.9717, lng: 77.5947 });
    await request(app)
      .post(`/api/riders/${r2.id}/location`)
      .set('Authorization', `Bearer ${r2.token}`)
      .send({ lat: 12.973, lng: 77.596 });

    const order = await createAndPayOrder(app, {
      customer: customers[0],
      restaurant: restaurants[0],
      key: 'timeout-order',
    });
    await query(
      `UPDATE orders SET status = 'READY', ready_at = UTC_TIMESTAMP(3), dispatch_status = 'UNASSIGNED' WHERE id = ?`,
      [order.id]
    );

    const firstOfferResult = await dispatchNextOffer(order.id);
    expect(firstOfferResult.action).toBe('offered');
    const firstOffer = firstOfferResult.offer;

    // Simulate expiration past 30s deadline
    await query(
      `UPDATE dispatch_offers SET expires_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 2 SECOND) WHERE id = ?`,
      [firstOffer.id]
    );

    // Rider 1 attempts late accept -> MUST fail with 410 OFFER_EXPIRED
    const lateAcceptRes = await request(app)
      .post(`/api/riders/${firstOffer.rider_id}/offers/${firstOffer.id}/accept`)
      .set('Authorization', `Bearer ${firstOffer.rider_id === r1.id ? r1.token : r2.token}`);
    expect(lateAcceptRes.status).toBe(410);
    expect(lateAcceptRes.body.error.code).toBe('OFFER_EXPIRED');

    // Expire helper also remains safe/idempotent
    await expireOffer(firstOffer.id, order.id);

    // Wait for worker to re-offer to the other rider
    const otherRider = firstOffer.rider_id === r1.id ? r2 : r1;
    const nextOffers = await waitFor(async () => {
      const res = await request(app)
        .get(`/api/riders/${otherRider.id}/offers`)
        .set('Authorization', `Bearer ${otherRider.token}`);
      return res.body.offers && res.body.offers.length > 0 ? res.body.offers : null;
    });
    expect(nextOffers).toBeTruthy();
    expect(nextOffers[0].order_id).toBe(order.id);
  });
});
