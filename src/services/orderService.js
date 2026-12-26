const crypto = require('crypto');
const { query, withTransaction } = require('../config/db');
const { AppError } = require('../utils/errors');
const { stableRequestHash } = require('../utils/crypto');
const { canTransition, getAllowedRoles } = require('../utils/stateMachine');
const { calculateOrderEta, round } = require('../utils/geo');
const { getRiderLocation } = require('./locationService');
const { publishOrderEvent } = require('./realtimeService');
const { insertOutboxEvent, publishOutboxEventNow } = require('./outboxService');

function serializeOrder(row, extras = {}) {
  const items = typeof row.items_json === 'string' ? JSON.parse(row.items_json) : row.items_json;
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id || null,
    status: row.status,
    payment_status: row.payment_status,
    dispatch_status: row.dispatch_status,
    items,
    total: Number(row.total),
    pickup: { lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) },
    dropoff: { lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) },
    version: row.version,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    assigned_at: row.assigned_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    cancellation_reason: row.cancellation_reason,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...extras,
  };
}

function assertOrderAccess(order, user) {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && order.customer_id === user.id) return;
  if (user.role === 'restaurant' && user.restaurantId && order.restaurant_id === user.restaurantId) return;
  if (user.role === 'rider' && user.riderId && order.rider_id === user.riderId) return;
  throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
}

async function createOrder({ customerId, restaurantId, items, dropoff, totalOverride, idempotencyKey }) {
  if (!idempotencyKey || !idempotencyKey.trim()) {
    throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
  }
  const cleanKey = idempotencyKey.trim();

  const restaurants = await query(
    `SELECT id, name, lat, lng FROM restaurants WHERE id = ? LIMIT 1`,
    [restaurantId]
  );
  if (restaurants.length === 0) {
    throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
  }
  const restaurant = restaurants[0];

  const computedTotal =
    totalOverride !== undefined && totalOverride !== null
      ? round(Number(totalOverride), 2)
      : round(
          items.reduce((sum, item) => sum + Number(item.price) * Number(item.quantity), 0),
          2
        );

  const requestHash = stableRequestHash({
    restaurant_id: restaurantId,
    items,
    dropoff,
    total: computedTotal,
  });

  // Fast-path idempotency check
  const existingRows = await query(
    `SELECT * FROM orders WHERE customer_id = ? AND idempotency_key = ? LIMIT 1`,
    [customerId, cleanKey]
  );
  if (existingRows.length > 0) {
    const existing = existingRows[0];
    if (existing.request_hash !== requestHash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key was already used with a different request payload'
      );
    }
    return { order: serializeOrder(existing), replayed: true };
  }

  const orderId = crypto.randomUUID();
  const pickupLat = Number(restaurant.lat);
  const pickupLng = Number(restaurant.lng);
  const dropoffLat = dropoff ? Number(dropoff.lat) : pickupLat + 0.01;
  const dropoffLng = dropoff ? Number(dropoff.lng) : pickupLng + 0.01;

  try {
    const createdRow = await withTransaction(async (conn) => {
      await conn.execute(
        `INSERT INTO orders
          (id, customer_id, restaurant_id, status, payment_status, dispatch_status, items_json, total,
           pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, idempotency_key, request_hash, version)
         VALUES (?, ?, ?, 'PLACED', 'PENDING', 'UNASSIGNED', ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          orderId,
          customerId,
          restaurantId,
          JSON.stringify(items),
          computedTotal,
          pickupLat,
          pickupLng,
          dropoffLat,
          dropoffLng,
          cleanKey,
          requestHash,
        ]
      );

      await conn.execute(
        `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, note)
         VALUES (?, NULL, 'PLACED', ?, 'customer', 'Order created')`,
        [orderId, customerId]
      );

      const [rows] = await conn.execute(`SELECT * FROM orders WHERE id = ? LIMIT 1`, [orderId]);
      return rows[0];
    });

    await publishOrderEvent(orderId, 'order.status', {
      status: 'PLACED',
      payment_status: 'PENDING',
    });

    return { order: serializeOrder(createdRow), replayed: false };
  } catch (err) {
    // Handle concurrent duplicate creation race on UNIQUE(customer_id, idempotency_key)
    if (err && err.code === 'ER_DUP_ENTRY') {
      const raceRows = await query(
        `SELECT * FROM orders WHERE customer_id = ? AND idempotency_key = ? LIMIT 1`,
        [customerId, cleanKey]
      );
      if (raceRows.length > 0) {
        const existing = raceRows[0];
        if (existing.request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_KEY_REUSED',
            'Idempotency-Key was already used with a different request payload'
          );
        }
        return { order: serializeOrder(existing), replayed: true };
      }
    }
    throw err;
  }
}

async function getOrderById(orderId, user, { includeHistory = true } = {}) {
  const rows = await query(`SELECT * FROM orders WHERE id = ? LIMIT 1`, [orderId]);
  if (rows.length === 0) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  const order = rows[0];

  if (user) {
    assertOrderAccess(order, user);
  }

  let riderLocation = null;
  if (order.rider_id) {
    riderLocation = await getRiderLocation(order.rider_id);
  }

  const eta = calculateOrderEta({
    orderStatus: order.status,
    pickupLat: Number(order.pickup_lat),
    pickupLng: Number(order.pickup_lng),
    dropoffLat: Number(order.dropoff_lat),
    dropoffLng: Number(order.dropoff_lng),
    riderLocation,
  });

  const extras = {
    rider_location: riderLocation,
    eta,
  };

  if (includeHistory) {
    extras.history = await query(
      `SELECT from_status, to_status, actor_id, actor_role, note, created_at
       FROM order_status_history
       WHERE order_id = ?
       ORDER BY id ASC`,
      [orderId]
    );
  }

  return serializeOrder(order, extras);
}

async function transitionOrderStatus({ orderId, targetStatus, user, reason = null }) {
  const result = await withTransaction(async (conn) => {
    const [orders] = await conn.execute(`SELECT * FROM orders WHERE id = ? FOR UPDATE`, [orderId]);
    if (orders.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    const order = orders[0];

    // Ownership checks
    if (user.role === 'customer' && order.customer_id !== user.id) {
      throw new AppError(403, 'FORBIDDEN', 'You can only update your own orders');
    }
    if (user.role === 'restaurant' && order.restaurant_id !== user.restaurantId) {
      throw new AppError(403, 'FORBIDDEN', 'You can only update orders for your restaurant');
    }
    if (user.role === 'rider' && order.rider_id !== user.riderId) {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can update this order');
    }

    if (!canTransition(order.status, targetStatus)) {
      throw new AppError(
        409,
        'ILLEGAL_STATUS_TRANSITION',
        `Cannot transition order from ${order.status} to ${targetStatus}`
      );
    }

    const allowedRoles = getAllowedRoles(order.status, targetStatus);
    if (!allowedRoles.includes(user.role)) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Role '${user.role}' cannot transition order from ${order.status} to ${targetStatus}`
      );
    }

    // M6: order can only be accepted after payment succeeds
    if (targetStatus === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order cannot be accepted before payment has succeeded'
      );
    }

    if (targetStatus === 'PICKED_UP' && !order.rider_id) {
      throw new AppError(
        409,
        'RIDER_NOT_ASSIGNED',
        'Order cannot be picked up before a rider is assigned'
      );
    }

    const timestampColumn = {
      ACCEPTED: 'accepted_at',
      READY: 'ready_at',
      PICKED_UP: 'picked_up_at',
      DELIVERED: 'delivered_at',
      CANCELLED: 'cancelled_at',
    }[targetStatus];

    const updates = ['status = ?', 'version = version + 1'];
    const params = [targetStatus];

    if (timestampColumn) {
      updates.push(`${timestampColumn} = UTC_TIMESTAMP(3)`);
    }
    if (targetStatus === 'CANCELLED' && reason) {
      updates.push('cancellation_reason = ?');
      params.push(reason.slice(0, 255));
    }

    params.push(orderId);
    await conn.execute(`UPDATE orders SET ${updates.join(', ')} WHERE id = ?`, params);

    // Free rider capacity on terminal transitions (DELIVERED or CANCELLED after assignment)
    if (
      order.rider_id &&
      (targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED')
    ) {
      await conn.execute(
        `UPDATE riders SET active_orders_count = GREATEST(active_orders_count - 1, 0) WHERE id = ?`,
        [order.rider_id]
      );
    }

    // Cancel any open dispatch offers when order is cancelled
    if (targetStatus === 'CANCELLED') {
      await conn.execute(
        `UPDATE dispatch_offers
         SET status = 'CANCELLED', responded_at = UTC_TIMESTAMP(3)
         WHERE order_id = ? AND status = 'PENDING'`,
        [orderId]
      );
    }

    await conn.execute(
      `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, note)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [orderId, order.status, targetStatus, user.id, user.role, reason || `Transitioned to ${targetStatus}`]
    );

    // Transactional outbox: guarantee dispatch event survives crash between DB commit and BullMQ enqueue
    let dispatchOutbox = null;
    if (targetStatus === 'READY' && !order.rider_id) {
      const payload = { reason: 'ready', retryCount: 0 };
      const outboxId = await insertOutboxEvent(conn, {
        eventType: 'DISPATCH_ORDER',
        aggregateId: orderId,
        payload,
      });
      dispatchOutbox = { outboxId, payload };
    }

    const [updatedRows] = await conn.execute(`SELECT * FROM orders WHERE id = ? LIMIT 1`, [orderId]);
    return {
      previousStatus: order.status,
      order: updatedRows[0],
      dispatchOutbox,
    };
  });

  // Fast-path async enqueue; if Redis/BullMQ is down right now, outbox relay recovers automatically
  if (result.dispatchOutbox) {
    await publishOutboxEventNow(result.dispatchOutbox.outboxId, {
      eventType: 'DISPATCH_ORDER',
      aggregateId: orderId,
      payload: result.dispatchOutbox.payload,
    });
  }

  const riderLocation = result.order.rider_id
    ? await getRiderLocation(result.order.rider_id)
    : null;

  const eta = calculateOrderEta({
    orderStatus: result.order.status,
    pickupLat: Number(result.order.pickup_lat),
    pickupLng: Number(result.order.pickup_lng),
    dropoffLat: Number(result.order.dropoff_lat),
    dropoffLng: Number(result.order.dropoff_lng),
    riderLocation,
  });

  await publishOrderEvent(orderId, 'order.status', {
    from_status: result.previousStatus,
    status: result.order.status,
    rider_id: result.order.rider_id,
    rider_location: riderLocation,
    eta,
  });

  return serializeOrder(result.order, { rider_location: riderLocation, eta });
}

/**
 * Finds active assigned orders for a rider so location pings broadcast live ETA updates.
 */
async function broadcastRiderLocationToOrders(riderId, location) {
  const activeOrders = await query(
    `SELECT id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
     FROM orders
     WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')`,
    [riderId]
  );

  await Promise.all(
    activeOrders.map((order) => {
      const eta = calculateOrderEta({
        orderStatus: order.status,
        pickupLat: Number(order.pickup_lat),
        pickupLng: Number(order.pickup_lng),
        dropoffLat: Number(order.dropoff_lat),
        dropoffLng: Number(order.dropoff_lng),
        riderLocation: location,
      });
      return publishOrderEvent(order.id, 'rider.location', {
        status: order.status,
        rider_id: riderId,
        rider_location: location,
        eta,
      });
    })
  );

  return activeOrders.length;
}

module.exports = {
  serializeOrder,
  assertOrderAccess,
  createOrder,
  getOrderById,
  transitionOrderStatus,
  broadcastRiderLocationToOrders,
};
