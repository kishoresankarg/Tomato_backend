const config = require('../config/env');
const { withTransaction } = require('../config/db');
const { verifyWebhookSignature } = require('../utils/crypto');
const { AppError } = require('../utils/errors');
const { round } = require('../utils/geo');
const { publishOrderEvent } = require('./realtimeService');

async function processPaymentWebhook({ rawBody, signatureHeader, event }) {
  // 1. Verify HMAC-SHA256 signature against EXACT raw body + replay tolerance window
  const verification = verifyWebhookSignature({
    headerValue: signatureHeader,
    rawBody,
    secret: config.PAYMENT_WEBHOOK_SECRET,
    toleranceSeconds: config.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
  });

  if (!verification.valid) {
    throw new AppError(
      401,
      'INVALID_WEBHOOK_SIGNATURE',
      `Webhook signature verification failed: ${verification.reason}`
    );
  }

  const eventId = event.id;
  const eventType = event.type;
  const orderId = event.data.order_id;
  const amount = round(Number(event.data.amount), 2);

  // 2. Process idempotently inside a transaction
  const outcome = await withTransaction(async (conn) => {
    const [existingEvents] = await conn.execute(
      `SELECT id, order_id, event_type FROM payment_events WHERE id = ? LIMIT 1`,
      [eventId]
    );
    if (existingEvents.length > 0) {
      return { duplicate: true, orderId: existingEvents[0].order_id, status: null };
    }

    const [orders] = await conn.execute(`SELECT * FROM orders WHERE id = ? FOR UPDATE`, [orderId]);
    if (orders.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }
    const order = orders[0];

    const expectedCents = Math.round(Number(order.total) * 100);
    const actualCents = Math.round(amount * 100);
    if (eventType === 'payment.succeeded' && actualCents !== expectedCents) {
      throw new AppError(
        400,
        'PAYMENT_AMOUNT_MISMATCH',
        `Payment amount ${amount} does not match order total ${Number(order.total)}`
      );
    }

    await conn.execute(
      `INSERT INTO payment_events (id, order_id, event_type, amount, raw_payload)
       VALUES (?, ?, ?, ?, ?)`,
      [eventId, orderId, eventType, amount, JSON.stringify(event)]
    );

    if (eventType === 'payment.succeeded') {
      if (order.status === 'PLACED' && config.AUTO_ACCEPT_ON_PAYMENT) {
        await conn.execute(
          `UPDATE orders
           SET payment_status = 'PAID',
               status = 'ACCEPTED',
               accepted_at = UTC_TIMESTAMP(3),
               version = version + 1
           WHERE id = ?`,
          [orderId]
        );
        await conn.execute(
          `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, note)
           VALUES (?, 'PLACED', 'ACCEPTED', NULL, 'payment_webhook', ?)`,
          [orderId, `Payment succeeded (event ${eventId})`]
        );
        return { duplicate: false, orderId, status: 'ACCEPTED', paymentStatus: 'PAID', transitioned: true };
      }

      await conn.execute(
        `UPDATE orders SET payment_status = 'PAID', version = version + 1 WHERE id = ?`,
        [orderId]
      );
      if (order.status === 'PLACED') {
        await conn.execute(
          `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, note)
           VALUES (?, 'PLACED', 'PLACED', NULL, 'payment_webhook', ?)`,
          [orderId, `Payment succeeded; awaiting restaurant acceptance (event ${eventId})`]
        );
      }
      return {
        duplicate: false,
        orderId,
        status: order.status,
        paymentStatus: 'PAID',
        transitioned: false,
      };
    }

    if (eventType === 'payment.failed') {
      if (order.payment_status !== 'PAID') {
        await conn.execute(
          `UPDATE orders SET payment_status = 'FAILED', version = version + 1 WHERE id = ?`,
          [orderId]
        );
      }
      return {
        duplicate: false,
        orderId,
        status: order.status,
        paymentStatus: order.payment_status === 'PAID' ? 'PAID' : 'FAILED',
        transitioned: false,
      };
    }

    return {
      duplicate: false,
      orderId,
      status: order.status,
      paymentStatus: order.payment_status,
      transitioned: false,
    };
  });

  if (!outcome.duplicate && outcome.transitioned) {
    await publishOrderEvent(outcome.orderId, 'order.status', {
      from_status: 'PLACED',
      status: 'ACCEPTED',
      payment_status: 'PAID',
      event_id: eventId,
    });
  }

  return {
    received: true,
    duplicate: outcome.duplicate,
    event_id: eventId,
    order_id: outcome.orderId,
    payment_status: outcome.paymentStatus || 'PAID',
    ...(outcome.status ? { order_status: outcome.status } : {}),
  };
}

module.exports = { processPaymentWebhook };
