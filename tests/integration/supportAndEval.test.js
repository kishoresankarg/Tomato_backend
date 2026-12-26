const request = require('supertest');
const { createApp } = require('../../src/app');
const {
  setupSuite,
  teardownSuite,
  resetDatabase,
  resetRedis,
  seedActors,
  createAndPayOrder,
} = require('../helpers');

describe('AI support grounding, eval hooks, and OpenAPI docs', () => {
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

  test('eval actors hook matches exact contract and Swagger docs load at /docs', async () => {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 3,
        restaurants: 2,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });

    expect(evalRes.status).toBe(201);
    expect(evalRes.body.riders).toHaveLength(3);
    expect(evalRes.body.restaurants).toHaveLength(2);
    expect(evalRes.body.customers).toHaveLength(2);

    for (const rider of evalRes.body.riders) {
      expect(rider).toHaveProperty('id');
      expect(rider).toHaveProperty('token');
      expect(rider.capacity).toBe(2);
    }

    const docsJson = await request(app).get('/docs/json');
    expect(docsJson.status).toBe(200);
    expect(docsJson.body.openapi).toBe('3.0.3');
    expect(docsJson.body.paths).toHaveProperty('/api/orders');
    expect(docsJson.body.paths).toHaveProperty('/api/payments/webhook');

    const docsHtml = await request(app).get('/docs/');
    expect(docsHtml.status).toBe(200);
  });

  test('POST /api/support/ask returns grounded status and delay classification from real order data', async () => {
    const { restaurants, customers } = await seedActors(app, {
      riders: 1,
      restaurants: 1,
      customers: 1,
    });

    const unpaidRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customers[0].token}`)
      .set('Idempotency-Key', 'support-unpaid')
      .send({
        restaurant_id: restaurants[0].id,
        items: [{ name: 'Biryani', quantity: 1, price: 18 }],
      });
    const order = unpaidRes.body;

    const supportRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customers[0].token}`)
      .send({
        order_id: order.id,
        question: 'Where is my order and why is it late?',
      });

    expect(supportRes.status).toBe(200);
    expect(supportRes.body.grounded).toBe(true);
    expect(supportRes.body.status).toBe('PLACED');
    expect(supportRes.body.delay_classification.reason_code).toBe('PAYMENT_PENDING');
    expect(supportRes.body.answer).toContain('PLACED');
    expect(supportRes.body.tool_calls.length).toBeGreaterThanOrEqual(3);

    // After payment, answer reflects ACCEPTED (never stale or invented)
    const paidOrder = await createAndPayOrder(app, {
      customer: customers[0],
      restaurant: restaurants[0],
      key: 'support-paid',
      total: 22,
    });
    const paidSupport = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customers[0].token}`)
      .send({
        order_id: paidOrder.id,
        question: 'Where is my order?',
      });
    expect(paidSupport.status).toBe(200);
    expect(paidSupport.body.status).toBe('ACCEPTED');
    expect(paidSupport.body.answer).toContain('ACCEPTED');
  });
});
