const crypto = require('crypto');
const { query, withTransaction } = require('../config/db');
const { enqueueOrderDispatch } = require('./dispatchQueue');
const logger = require('../config/logger');

const MAX_OUTBOX_ATTEMPTS = 10;
const ENQUEUE_TIMEOUT_MS = 1500;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Records an outbox event INSIDE an active MySQL transaction so a crash
 * between DB commit and BullMQ enqueue can never lose a dispatch event.
 */
async function insertOutboxEvent(conn, { eventType, aggregateId, payload, delayMs = 0 }) {
  const id = crypto.randomUUID();
  const delaySeconds = Math.max(0, Math.ceil(delayMs / 1000));
  await conn.execute(
    `INSERT INTO outbox_events (id, event_type, aggregate_id, payload_json, status, available_at)
     VALUES (?, ?, ?, ?, 'PENDING', DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? SECOND))`,
    [id, eventType, aggregateId, JSON.stringify(payload), delaySeconds]
  );
  return id;
}

/**
 * Fast-path publish immediately after transaction commit.
 * If Redis/BullMQ is temporarily unreachable, the row stays PENDING for the relay.
 */
async function publishOutboxEventNow(outboxId, { eventType, aggregateId, payload }) {
  try {
    if (eventType === 'DISPATCH_ORDER') {
      await withTimeout(
        enqueueOrderDispatch(aggregateId, {
          delayMs: payload.delayMs || 0,
          retryCount: payload.retryCount || 0,
          reason: payload.reason || 'outbox',
        }),
        ENQUEUE_TIMEOUT_MS,
        'BullMQ enqueue'
      );
    }
    await query(
      `UPDATE outbox_events
       SET status = 'PUBLISHED', published_at = UTC_TIMESTAMP(3), last_error = NULL
       WHERE id = ? AND status = 'PENDING'`,
      [outboxId]
    );
    return true;
  } catch (err) {
    logger.warn('Fast-path outbox publish failed; relay will retry', {
      outboxId,
      eventType,
      aggregateId,
      error: err.message,
    });
    await query(
      `UPDATE outbox_events
       SET attempts = attempts + 1,
           last_error = ?,
           available_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 2 SECOND)
       WHERE id = ? AND status = 'PENDING'`,
      [String(err.message).slice(0, 255), outboxId]
    ).catch(() => {});
    return false;
  }
}

/**
 * Periodic outbox relay using MySQL 8.4 FOR UPDATE SKIP LOCKED so multiple
 * worker instances can safely relay pending events without duplicates.
 */
async function relayPendingOutboxEvents(batchSize = 50) {
  const claimed = await withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT id, event_type, aggregate_id, payload_json, attempts
       FROM outbox_events
       WHERE status = 'PENDING' AND available_at <= UTC_TIMESTAMP(3)
       ORDER BY available_at ASC
       LIMIT ${Math.max(1, Math.min(Number(batchSize) || 50, 200))}
       FOR UPDATE SKIP LOCKED`
    );

    if (rows.length === 0) return [];

    // Bump attempts and push available_at slightly forward as an in-flight lease
    const ids = rows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(',');
    await conn.execute(
      `UPDATE outbox_events
       SET attempts = attempts + 1,
           available_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 10 SECOND)
       WHERE id IN (${placeholders})`,
      ids
    );
    return rows;
  });

  let published = 0;
  for (const row of claimed) {
    const payload =
      typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json;
    try {
      if (row.event_type === 'DISPATCH_ORDER') {
        await withTimeout(
          enqueueOrderDispatch(row.aggregate_id, {
            delayMs: 0,
            retryCount: payload.retryCount || 0,
            reason: payload.reason || 'outbox_relay',
          }),
          ENQUEUE_TIMEOUT_MS,
          'BullMQ relay enqueue'
        );
      }
      await query(
        `UPDATE outbox_events
         SET status = 'PUBLISHED', published_at = UTC_TIMESTAMP(3), last_error = NULL
         WHERE id = ?`,
        [row.id]
      );
      published += 1;
    } catch (err) {
      const nextStatus = row.attempts + 1 >= MAX_OUTBOX_ATTEMPTS ? 'FAILED' : 'PENDING';
      const backoffSec = Math.min(60, 2 ** Math.min(row.attempts + 1, 5));
      await query(
        `UPDATE outbox_events
         SET status = ?,
             last_error = ?,
             available_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? SECOND)
         WHERE id = ?`,
        [nextStatus, String(err.message).slice(0, 255), backoffSec, row.id]
      );
      logger.error('Outbox relay publish failed', {
        outboxId: row.id,
        nextStatus,
        error: err.message,
      });
    }
  }

  return { claimed: claimed.length, published };
}

/**
 * Safety-net reconciler: expires any PENDING offers whose BullMQ delayed job
 * was lost during a Redis restart/crash and queues re-dispatch via outbox.
 */
async function reconcileStalePendingOffers(batchSize = 50) {
  const stale = await query(
    `SELECT id, order_id FROM dispatch_offers
     WHERE status = 'PENDING' AND expires_at <= UTC_TIMESTAMP(3)
     LIMIT ${Math.max(1, Math.min(Number(batchSize) || 50, 200))}`
  );
  if (stale.length === 0) return 0;

  let recovered = 0;
  for (const row of stale) {
    const outboxEvent = await withTransaction(async (conn) => {
      const [offers] = await conn.execute(
        `SELECT status, (expires_at <= UTC_TIMESTAMP(3)) AS is_expired
         FROM dispatch_offers WHERE id = ? FOR UPDATE`,
        [row.id]
      );
      if (offers.length === 0 || offers[0].status !== 'PENDING' || Number(offers[0].is_expired) !== 1) {
        return null;
      }
      await conn.execute(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = UTC_TIMESTAMP(3) WHERE id = ?`,
        [row.id]
      );
      const [orders] = await conn.execute(
        `SELECT status, rider_id FROM orders WHERE id = ? FOR UPDATE`,
        [row.order_id]
      );
      if (orders.length > 0 && orders[0].status === 'READY' && orders[0].rider_id === null) {
        const outboxId = await insertOutboxEvent(conn, {
          eventType: 'DISPATCH_ORDER',
          aggregateId: row.order_id,
          payload: { reason: 'stale_offer_reconcile', retryCount: 0 },
        });
        return { outboxId, orderId: row.order_id };
      }
      return null;
    });

    if (outboxEvent) {
      await publishOutboxEventNow(outboxEvent.outboxId, {
        eventType: 'DISPATCH_ORDER',
        aggregateId: outboxEvent.orderId,
        payload: { reason: 'stale_offer_reconcile', retryCount: 0 },
      });
      recovered += 1;
    }
  }
  return recovered;
}

/**
 * Recovery from complete Redis data loss (e.g. Render Free Key Value restart/wipe):
 * Finds unassigned READY orders in MySQL that have NO active unexpired PENDING offer
 * and NO PENDING outbox event, then re-queues dispatch via the transactional outbox.
 */
async function reconcileOrphanReadyOrders(batchSize = 50, minAgeSeconds = 5) {
  const orphans = await query(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND o.dispatch_status IN ('UNASSIGNED', 'OFFERING', 'EXHAUSTED')
       AND COALESCE(o.ready_at, o.updated_at) <= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? SECOND)
       AND NOT EXISTS (
         SELECT 1 FROM dispatch_offers d
         WHERE d.order_id = o.id
           AND d.status = 'PENDING'
           AND d.expires_at > UTC_TIMESTAMP(3)
       )
       AND NOT EXISTS (
         SELECT 1 FROM outbox_events e
         WHERE e.aggregate_id = o.id
           AND e.event_type = 'DISPATCH_ORDER'
           AND e.status = 'PENDING'
       )
     LIMIT ${Math.max(1, Math.min(Number(batchSize) || 50, 200))}`,
    [Math.max(0, Number(minAgeSeconds) || 0)]
  );

  if (orphans.length === 0) return 0;

  let recovered = 0;
  for (const row of orphans) {
    const outboxEvent = await withTransaction(async (conn) => {
      const [orders] = await conn.execute(
        `SELECT status, rider_id FROM orders WHERE id = ? FOR UPDATE`,
        [row.id]
      );
      if (orders.length === 0 || orders[0].status !== 'READY' || orders[0].rider_id !== null) {
        return null;
      }
      const [activeOffers] = await conn.execute(
        `SELECT id FROM dispatch_offers
         WHERE order_id = ? AND status = 'PENDING' AND expires_at > UTC_TIMESTAMP(3)
         LIMIT 1`,
        [row.id]
      );
      if (activeOffers.length > 0) return null;

      const [pendingOutbox] = await conn.execute(
        `SELECT id FROM outbox_events
         WHERE aggregate_id = ? AND event_type = 'DISPATCH_ORDER' AND status = 'PENDING'
         LIMIT 1`,
        [row.id]
      );
      if (pendingOutbox.length > 0) return null;

      const payload = { reason: 'redis_recovery_orphan', retryCount: 0 };
      const outboxId = await insertOutboxEvent(conn, {
        eventType: 'DISPATCH_ORDER',
        aggregateId: row.id,
        payload,
      });
      return { outboxId, orderId: row.id, payload };
    });

    if (outboxEvent) {
      await publishOutboxEventNow(outboxEvent.outboxId, {
        eventType: 'DISPATCH_ORDER',
        aggregateId: outboxEvent.orderId,
        payload: outboxEvent.payload,
      });
      recovered += 1;
    }
  }

  if (recovered > 0) {
    logger.info('Recovered orphan READY orders via MySQL source of truth', { recovered });
  }
  return recovered;
}

module.exports = {
  insertOutboxEvent,
  publishOutboxEventNow,
  relayPendingOutboxEvents,
  reconcileStalePendingOffers,
  reconcileOrphanReadyOrders,
};
