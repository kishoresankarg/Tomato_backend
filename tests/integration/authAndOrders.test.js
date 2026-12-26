const request = require('supertest');
const { createApp } = require('../../src/app');
const { setupSuite, teardownSuite, resetDatabase, resetRedis, createAndPayOrder } = require('../helpers');

describe('Auth, validation, idempotency, and order state machine', () => {
  let app;

  beforeAll(async () => {
    await setupSuite();
    app = createApp();
  });

  beforeEach(async () => {
    await resetDatabase();
    await resetRedis();
  });

  afterAll(async () => {
    await teardownSuite();
  });

  test('rejects public self-registration as admin', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({
        email: 'hacker@tomato.test',
        password: 'password123',
        name: 'Sneaky Admin',
        role: 'admin',
      });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('registers actors, logs in, creates idempotent order, rejects conflicts & illegal transitions', async () => {
    const restRes = await request(app)
      .post('/api/auth/register')
      .send({
        email: 'chef@tomato.test',
        password: 'password123',
        name: 'Chef Mario',
        role: 'restaurant',
        restaurant: { name: 'Mario Pizza', lat: 12.9716, lng: 77.5946 },
      });
    expect(restRes.status).toBe(201);
    const restaurant = { id: restRes.body.user.restaurant_id, token: restRes.body.token };

    const custRes = await request(app)
      .post('/api/auth/register')
      .send({
        email: 'alice@tomato.test',
        password: 'password123',
        name: 'Alice',
        role: 'customer',
      });
    expect(custRes.status).toBe(201);
    const customer = { id: custRes.body.user.id, token: custRes.body.token };

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alice@tomato.test', password: 'password123' });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.token).toBeTruthy();

    // Missing Idempotency-Key returns consistent error envelope
    const noKeyRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .send({
        restaurant_id: restaurant.id,
        items: [{ name: 'Pizza', quantity: 2, price: 12.5 }],
      });
    expect(noKeyRes.status).toBe(400);
    expect(noKeyRes.body.error.code).toBe('MISSING_IDEMPOTENCY_KEY');

    // Create order idempotently
    const payload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Pizza', quantity: 2, price: 12.5 }],
      dropoff: { lat: 12.98, lng: 77.6 },
    };
    const create1 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'idem-order-1')
      .send(payload);
    expect(create1.status).toBe(201);
    expect(create1.body).toMatchObject({ status: 'PLACED', total: 25, payment_status: 'PENDING' });

    // Replay with same key and payload returns same order ID
    const create2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'idem-order-1')
      .send(payload);
    expect(create2.status).toBe(200);
    expect(create2.headers['idempotent-replay']).toBe('true');
    expect(create2.body.id).toBe(create1.body.id);

    // Same key with DIFFERENT payload rejected with 409
    const conflictRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'idem-order-1')
      .send({ ...payload, items: [{ name: 'Pasta', quantity: 1, price: 10 }] });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Cannot accept before payment succeeds (M6)
    const unpaidAccept = await request(app)
      .post(`/api/orders/${create1.body.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);
    expect(unpaidAccept.body.error.code).toBe('PAYMENT_REQUIRED');

    // Cannot skip straight from PLACED to READY
    const illegalSkip = await request(app)
      .post(`/api/orders/${create1.body.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    expect(illegalSkip.status).toBe(409);
    expect(illegalSkip.body.error.code).toBe('ILLEGAL_STATUS_TRANSITION');

    // Customer cannot mark order ACCEPTED (RBAC)
    const paidOrder = await createAndPayOrder(app, {
      customer,
      restaurant,
      key: 'idem-order-2',
      total: 30,
    });
    const custReady = await request(app)
      .post(`/api/orders/${paidOrder.id}/status`)
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ status: 'READY' });
    expect(custReady.status).toBe(403);
    expect(custReady.body.error.code).toBe('FORBIDDEN');

    // Customer can cancel ACCEPTED order
    const cancelRes = await request(app)
      .post(`/api/orders/${paidOrder.id}/status`)
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ status: 'CANCELLED', reason: 'Changed my mind' });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.status).toBe('CANCELLED');

    // Cancelled order rejects further transitions
    const afterCancel = await request(app)
      .post(`/api/orders/${paidOrder.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    expect(afterCancel.status).toBe(409);
  });
});
