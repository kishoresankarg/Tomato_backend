const request = require('supertest');
const config = require('../../src/config/env');
const { createApp } = require('../../src/app');
const { signWebhookPayload } = require('../../src/utils/crypto');
const { setupSuite, teardownSuite, resetDatabase, resetRedis, seedActors } = require('../helpers');

describe('Payment webhook verification and idempotency', () => {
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

  test('rejects forged, replayed, and mismatched webhooks; accepts valid and deduplicates duplicates', async () => {
    const { restaurants, customers } = await seedActors(app, { riders: 1, restaurants: 1, customers: 1 });
    const createRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customers[0].token}`)
      .set('Idempotency-Key', 'pay-test-1')
      .send({
        restaurant_id: restaurants[0].id,
        items: [{ name: 'Burger', quantity: 2, price: 10 }],
      });
    const order = createRes.body;

    const rawBody = JSON.stringify({
      id: 'evt_pay_123',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 20 },
    });
    const now = Math.floor(Date.now() / 1000);

    // 1. Forged signature (wrong secret)
    const badSig = signWebhookPayload('wrong_secret', now, rawBody);
    const forgedRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${now},v1=${badSig}`)
      .send(rawBody);
    expect(forgedRes.status).toBe(401);
    expect(forgedRes.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    // 2. Replayed old timestamp
    const oldTs = now - 600;
    const oldSig = signWebhookPayload(config.PAYMENT_WEBHOOK_SECRET, oldTs, rawBody);
    const replayRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${oldTs},v1=${oldSig}`)
      .send(rawBody);
    expect(replayRes.status).toBe(401);

    // 3. Amount mismatch
    const wrongAmtBody = JSON.stringify({
      id: 'evt_wrong_amt',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 5 },
    });
    const wrongAmtSig = signWebhookPayload(config.PAYMENT_WEBHOOK_SECRET, now, wrongAmtBody);
    const mismatchRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${now},v1=${wrongAmtSig}`)
      .send(wrongAmtBody);
    expect(mismatchRes.status).toBe(400);
    expect(mismatchRes.body.error.code).toBe('PAYMENT_AMOUNT_MISMATCH');

    // 4. Valid webhook succeeds and transitions PLACED -> ACCEPTED
    const validSig = signWebhookPayload(config.PAYMENT_WEBHOOK_SECRET, now, rawBody);
    const okRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${now},v1=${validSig}`)
      .send(rawBody);
    expect(okRes.status).toBe(200);
    expect(okRes.body.duplicate).toBe(false);
    expect(okRes.body.order_status).toBe('ACCEPTED');

    // 5. Duplicate webhook event id is idempotent
    const dupRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${now},v1=${validSig}`)
      .send(rawBody);
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.duplicate).toBe(true);

    // Order state verified
    const getOrder = await request(app)
      .get(`/api/orders/${order.id}`)
      .set('Authorization', `Bearer ${customers[0].token}`);
    expect(getOrder.status).toBe(200);
    expect(getOrder.body.status).toBe('ACCEPTED');
    expect(getOrder.body.payment_status).toBe('PAID');
  });
});
