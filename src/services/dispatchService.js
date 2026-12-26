const crypto = require('crypto');
const { query, withTransaction } = require('../config/db');
const config = require('../config/env');
const { AppError } = require('../utils/errors');
const { findNearbyOnlineRiders, getRiderLocation } = require('./locationService');
const { calculateOrderEta, calculateBatchCompatibility, round } = require('../utils/geo');
const { publishOrderEvent } = require('./realtimeService');
const { calculateAreaSurge } = require('./surgeService');
const { insertOutboxEvent, publishOutboxEventNow } = require('./outboxService');
const {
  enqueueOrderDispatch,
  scheduleOfferTimeout,
  cancelOfferTimeout,
} = require('./dispatchQueue');
const logger = require('../config/logger');

/**
 * Evaluates a list of candidate riders against spare capacity, pending offers,
 * route-compatible batching rules, and surge scoring.
 */
async function selectBestCandidate({ order, nearby, surge }) {
  const ids = nearby.map((n) => n.rider_id);
  const placeholders = ids.map(() => '?').join(',');

  const dbRiders = await query(
    `SELECT r.id, r.capacity, r.active_orders_count,
            COUNT(CASE WHEN o.status = 'PENDING' AND o.expires_at > UTC_TIMESTAMP(3) THEN 1 END) AS pending_offers_count
     FROM riders r
     LEFT JOIN dispatch_offers o ON o.rider_id = r.id
     WHERE r.id IN (${placeholders}) AND r.active_orders_count < r.capacity
     GROUP BY r.id, r.capacity, r.active_orders_count
     HAVING (r.active_orders_count + pending_offers_count) < r.capacity`,
    ids
  );

  if (dbRiders.length === 0) return null;
  const riderMetaById = new Map(dbRiders.map((r) => [r.id, r]));

  // Fetch active orders for busy candidates only if batching is enabled
  const busyRiderIds = dbRiders.filter((r) => r.active_orders_count > 0).map((r) => r.id);
  const activeOrdersByRider = new Map();
  if (config.ENABLE_BATCHING && busyRiderIds.length > 0) {
    const bPlaceholders = busyRiderIds.map(() => '?').join(',');
    const activeRows = await query(
      `SELECT id, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
       FROM orders
       WHERE rider_id IN (${bPlaceholders}) AND status IN ('READY', 'PICKED_UP')`,
      busyRiderIds
    );
    for (const row of activeRows) {
      if (!activeOrdersByRider.has(row.rider_id)) {
        activeOrdersByRider.set(row.rider_id, []);
      }
      activeOrdersByRider.get(row.rider_id).push(row);
    }
  }

  const freeChoices = [];
  const batchChoices = [];

  for (const candidate of nearby) {
    const meta = riderMetaById.get(candidate.rider_id);
    if (!meta) continue;

    const spareSlots = meta.capacity - (meta.active_orders_count + Number(meta.pending_offers_count));
    // During surge, slightly reward riders with more spare capacity to maximize fleet throughput
    const effectiveScore = surge.is_surge
      ? candidate.distance_km / (1 + 0.15 * Math.max(0, spareSlots - 1))
      : candidate.distance_km;

    if (meta.active_orders_count === 0) {
      freeChoices.push({
        ...candidate,
        offer_type: 'SINGLE',
        detour_km: null,
        effective_score: effectiveScore,
      });
    } else if (config.ENABLE_BATCHING) {
      const activeOrders = activeOrdersByRider.get(candidate.rider_id) || [];
      if (activeOrders.length === 0) continue;

      const compat = calculateBatchCompatibility({
        activeOrder: activeOrders[0],
        newOrder: order,
        riderLocation: { lat: candidate.lat, lng: candidate.lng },
      });

      if (
        compat.pickup_distance_km <= config.BATCH_PICKUP_MAX_KM &&
        compat.detour_km <= config.BATCH_DETOUR_MAX_KM
      ) {
        batchChoices.push({
          ...candidate,
          offer_type: 'BATCH',
          detour_km: compat.detour_km,
          effective_score: effectiveScore + compat.detour_km * 0.5,
        });
      }
    }
  }

  freeChoices.sort((a, b) => a.effective_score - b.effective_score);
  batchChoices.sort((a, b) => a.effective_score - b.effective_score);

  if (batchChoices.length > 0 && freeChoices.length === 0) {
    return batchChoices[0];
  }
  if (freeChoices.length > 0 && batchChoices.length > 0) {
    // Prefer a route-compatible batch rider only if meaningfully closer than the nearest free rider
    const bestBatch = batchChoices[0];
    const bestFree = freeChoices[0];
    if (bestBatch.distance_km + 0.5 < bestFree.distance_km) {
      return bestBatch;
    }
    return bestFree;
  }
  return freeChoices[0] || batchChoices[0] || null;
}

/**
 * Selects the best online, spare-capacity rider not already offered this order
 * and creates a PENDING offer expiring in OFFER_TIMEOUT_MS (30s default).
 */
async function dispatchNextOffer(orderId, { retryCount = 0, _localAttempt = 0 } = {}) {
  const orders = await query(
    `SELECT id, status, rider_id, dispatch_status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
     FROM orders WHERE id = ? LIMIT 1`,
    [orderId]
  );

  if (orders.length === 0) {
    return { action: 'skipped', reason: 'order_not_found' };
  }

  const order = orders[0];
  if (order.status !== 'READY' || order.rider_id !== null) {
    return { action: 'skipped', reason: 'order_not_dispatchable', status: order.status };
  }

  const activeOffers = await query(
    `SELECT id, rider_id, expires_at FROM dispatch_offers
     WHERE order_id = ? AND status = 'PENDING' AND expires_at > UTC_TIMESTAMP(3)
     LIMIT 1`,
    [orderId]
  );
  if (activeOffers.length > 0) {
    return { action: 'skipped', reason: 'active_offer_exists', offerId: activeOffers[0].id };
  }

  const priorOffers = await query(
    `SELECT rider_id FROM dispatch_offers WHERE order_id = ?`,
    [orderId]
  );
  const excludeRiderIds = priorOffers.map((r) => r.rider_id);
  const attemptNumber = priorOffers.length + 1;

  // Surge-aware search radius & scoring
  const surge = config.ENABLE_SURGE_ASSIGNMENT
    ? await calculateAreaSurge({
        lat: order.pickup_lat,
        lng: order.pickup_lng,
        radiusKm: config.DISPATCH_RADIUS_KM,
      })
    : { is_surge: false, surge_multiplier: 1.0, recommended_radius_km: config.DISPATCH_RADIUS_KM };

  const radii = surge.is_surge
    ? [config.DISPATCH_MAX_RADIUS_KM]
    : [
        config.DISPATCH_RADIUS_KM,
        Math.min(config.DISPATCH_RADIUS_KM * 2, config.DISPATCH_MAX_RADIUS_KM),
        config.DISPATCH_MAX_RADIUS_KM,
      ].filter((v, idx, arr) => arr.indexOf(v) === idx);

  let chosenCandidate = null;
  for (const radiusKm of radii) {
    const nearby = await findNearbyOnlineRiders({
      lat: order.pickup_lat,
      lng: order.pickup_lng,
      radiusKm,
      count: 100,
      excludeRiderIds,
    });
    if (nearby.length === 0) continue;

    chosenCandidate = await selectBestCandidate({ order, nearby, surge });
    if (chosenCandidate) break;
  }

  if (!chosenCandidate) {
    await query(
      `UPDATE orders SET dispatch_status = 'EXHAUSTED'
       WHERE id = ? AND status = 'READY' AND rider_id IS NULL`,
      [orderId]
    );

    if (retryCount < config.DISPATCH_MAX_RETRIES) {
      await enqueueOrderDispatch(orderId, {
        delayMs: config.DISPATCH_RETRY_DELAY_MS,
        retryCount: retryCount + 1,
        reason: 'exhausted_retry',
      });
      await publishOrderEvent(orderId, 'dispatch.retrying', {
        status: 'READY',
        dispatch_status: 'EXHAUSTED',
        retry_count: retryCount + 1,
        surge_multiplier: surge.surge_multiplier,
      });
      return { action: 'retrying', retryCount: retryCount + 1 };
    }

    await publishOrderEvent(orderId, 'dispatch.exhausted', {
      status: 'READY',
      dispatch_status: 'EXHAUSTED',
      surge_multiplier: surge.surge_multiplier,
    });
    return { action: 'exhausted' };
  }

  const timeoutSeconds = Math.max(1, Math.ceil(config.OFFER_TIMEOUT_MS / 1000));
  const offerId = crypto.randomUUID();

  // Atomically create offer in canonical lock order: orders -> riders -> dispatch_offers
  const result = await withTransaction(async (conn) => {
    const [lockedOrders] = await conn.execute(
      `SELECT id, status, rider_id FROM orders WHERE id = ? FOR UPDATE`,
      [orderId]
    );
    if (lockedOrders.length === 0) {
      return { created: false, reason: 'order_not_found' };
    }
    const lockedOrder = lockedOrders[0];
    if (lockedOrder.status !== 'READY' || lockedOrder.rider_id !== null) {
      return { created: false, reason: 'order_not_dispatchable' };
    }

    const [existingPending] = await conn.execute(
      `SELECT id FROM dispatch_offers
       WHERE order_id = ? AND status = 'PENDING' AND expires_at > UTC_TIMESTAMP(3)
       LIMIT 1`,
      [orderId]
    );
    if (existingPending.length > 0) {
      return { created: false, reason: 'active_offer_exists', offerId: existingPending[0].id };
    }

    await conn.execute(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = UTC_TIMESTAMP(3)
       WHERE order_id = ? AND status = 'PENDING' AND expires_at <= UTC_TIMESTAMP(3)`,
      [orderId]
    );

    const [lockedRiders] = await conn.execute(
      `SELECT id, capacity, active_orders_count FROM riders WHERE id = ? FOR UPDATE`,
      [chosenCandidate.rider_id]
    );
    if (
      lockedRiders.length === 0 ||
      lockedRiders[0].active_orders_count >= lockedRiders[0].capacity
    ) {
      return { created: false, reason: 'rider_unavailable' };
    }

    const [pendingCountRows] = await conn.execute(
      `SELECT COUNT(*) AS cnt FROM dispatch_offers
       WHERE rider_id = ? AND status = 'PENDING' AND expires_at > UTC_TIMESTAMP(3)`,
      [chosenCandidate.rider_id]
    );
    const pendingCount = Number(pendingCountRows[0]?.cnt || 0);
    if (lockedRiders[0].active_orders_count + pendingCount >= lockedRiders[0].capacity) {
      return { created: false, reason: 'rider_unavailable' };
    }

    await conn.execute(
      `INSERT INTO dispatch_offers
        (id, order_id, rider_id, status, distance_km, offer_type, detour_km, surge_multiplier, attempt_number, offered_at, expires_at)
       VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? SECOND))`,
      [
        offerId,
        orderId,
        chosenCandidate.rider_id,
        round(chosenCandidate.distance_km, 3),
        chosenCandidate.offer_type,
        chosenCandidate.detour_km,
        round(surge.surge_multiplier, 2),
        attemptNumber,
        timeoutSeconds,
      ]
    );

    await conn.execute(
      `UPDATE orders SET dispatch_status = 'OFFERING', version = version + 1 WHERE id = ?`,
      [orderId]
    );

    const [offerRows] = await conn.execute(
      `SELECT id, order_id, rider_id, status, distance_km, offer_type, detour_km, surge_multiplier,
              attempt_number, offered_at, expires_at
       FROM dispatch_offers WHERE id = ?`,
      [offerId]
    );

    return { created: true, offer: offerRows[0] };
  });

  if (!result.created) {
    if (result.reason === 'rider_unavailable' && _localAttempt < 5) {
      return dispatchNextOffer(orderId, { retryCount, _localAttempt: _localAttempt + 1 });
    }
    if (result.reason === 'rider_unavailable') {
      if (retryCount < config.DISPATCH_MAX_RETRIES) {
        await enqueueOrderDispatch(orderId, {
          delayMs: Math.min(config.DISPATCH_RETRY_DELAY_MS, 500),
          retryCount: retryCount + 1,
          reason: 'contention_retry',
        });
        return { action: 'retrying', retryCount: retryCount + 1 };
      }
      return { action: 'exhausted', reason: 'rider_contention' };
    }
    return { action: 'skipped', reason: result.reason };
  }

  await scheduleOfferTimeout(offerId, orderId, config.OFFER_TIMEOUT_MS);

  await publishOrderEvent(orderId, 'dispatch.offering', {
    status: 'READY',
    dispatch_status: 'OFFERING',
    offer_id: offerId,
    offer_type: result.offer.offer_type,
    surge_multiplier: Number(result.offer.surge_multiplier),
    candidate_rider_id: chosenCandidate.rider_id,
    attempt_number: attemptNumber,
    expires_at: result.offer.expires_at,
  });

  logger.info('Dispatch offer created', {
    orderId,
    offerId,
    riderId: chosenCandidate.rider_id,
    offerType: result.offer.offer_type,
    surgeMultiplier: Number(result.offer.surge_multiplier),
    distanceKm: round(chosenCandidate.distance_km, 3),
    attemptNumber,
  });

  return { action: 'offered', offer: result.offer };
}

/**
 * Concurrency-safe offer acceptance.
 */
async function acceptOffer({ riderId, offerId }) {
  const lookups = await query(
    `SELECT id, order_id, rider_id FROM dispatch_offers WHERE id = ? LIMIT 1`,
    [offerId]
  );

  if (lookups.length === 0) {
    throw new AppError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found');
  }
  const lookup = lookups[0];
  if (lookup.rider_id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'This dispatch offer does not belong to the specified rider');
  }

  const outcome = await withTransaction(async (conn) => {
    // Lock 1: order row
    const [orders] = await conn.execute(
      `SELECT id, status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, total
       FROM orders WHERE id = ? FOR UPDATE`,
      [lookup.order_id]
    );
    if (orders.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    const order = orders[0];

    // Lock 2: rider row
    const [riders] = await conn.execute(
      `SELECT id, capacity, active_orders_count FROM riders WHERE id = ? FOR UPDATE`,
      [riderId]
    );
    if (riders.length === 0) {
      throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
    }

    // Lock 3: offer row
    const [offers] = await conn.execute(
      `SELECT id, order_id, rider_id, status, offer_type, detour_km, surge_multiplier, expires_at,
              (expires_at <= UTC_TIMESTAMP(3)) AS is_expired
       FROM dispatch_offers WHERE id = ? FOR UPDATE`,
      [offerId]
    );
    if (offers.length === 0) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found');
    }
    const offer = offers[0];

    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && Number(offer.is_expired) === 1)) {
      if (offer.status === 'PENDING') {
        await conn.execute(
          `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = UTC_TIMESTAMP(3) WHERE id = ?`,
          [offerId]
        );
      }
      let outbox = null;
      if (order.status === 'READY' && order.rider_id === null) {
        const payload = { reason: 'late_accept_expired', retryCount: 0 };
        const outboxId = await insertOutboxEvent(conn, {
          eventType: 'DISPATCH_ORDER',
          aggregateId: lookup.order_id,
          payload,
        });
        outbox = { outboxId, payload };
      }
      return { expired: true, outbox };
    }

    if (offer.status === 'REJECTED' || offer.status === 'CANCELLED' || offer.status === 'SUPERSEDED') {
      throw new AppError(409, 'OFFER_NOT_ACTIVE', `Offer is already ${offer.status}`);
    }

    if (offer.status === 'ACCEPTED') {
      throw new AppError(409, 'OFFER_ALREADY_ACCEPTED', 'Offer has already been accepted');
    }

    if (order.status !== 'READY') {
      throw new AppError(409, 'ORDER_NOT_READY', `Order cannot be accepted in status ${order.status}`);
    }

    if (order.rider_id !== null) {
      await conn.execute(
        `UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = UTC_TIMESTAMP(3) WHERE id = ?`,
        [offerId]
      );
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider');
    }

    // Atomic capacity reservation
    const [capResult] = await conn.execute(
      `UPDATE riders
       SET active_orders_count = active_orders_count + 1
       WHERE id = ? AND active_orders_count < capacity`,
      [riderId]
    );
    if (capResult.affectedRows === 0) {
      throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider has reached maximum carrying capacity');
    }

    // Atomic offer accept with DB-side expiry guard
    const [offerResult] = await conn.execute(
      `UPDATE dispatch_offers
       SET status = 'ACCEPTED', responded_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND status = 'PENDING' AND expires_at > UTC_TIMESTAMP(3)`,
      [offerId]
    );
    if (offerResult.affectedRows === 0) {
      throw new AppError(410, 'OFFER_EXPIRED', 'Dispatch offer has expired');
    }

    // Atomic order assignment
    const [orderResult] = await conn.execute(
      `UPDATE orders
       SET rider_id = ?, dispatch_status = 'ASSIGNED', assigned_at = UTC_TIMESTAMP(3), version = version + 1
       WHERE id = ? AND rider_id IS NULL AND status = 'READY'`,
      [riderId, order.id]
    );
    if (orderResult.affectedRows === 0) {
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order is no longer available for assignment');
    }

    await conn.execute(
      `UPDATE dispatch_offers
       SET status = 'SUPERSEDED', responded_at = UTC_TIMESTAMP(3)
       WHERE order_id = ? AND id <> ? AND status = 'PENDING'`,
      [order.id, offerId]
    );

    const [updatedOrders] = await conn.execute(
      `SELECT id, status, total, payment_status, dispatch_status, rider_id,
              pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, assigned_at
       FROM orders WHERE id = ?`,
      [order.id]
    );

    return { expired: false, order: updatedOrders[0], offer };
  });

  if (outcome.expired) {
    if (outcome.outbox) {
      await publishOutboxEventNow(outcome.outbox.outboxId, {
        eventType: 'DISPATCH_ORDER',
        aggregateId: lookup.order_id,
        payload: outcome.outbox.payload,
      });
    }
    throw new AppError(410, 'OFFER_EXPIRED', 'Dispatch offer has expired and can no longer be accepted');
  }

  await cancelOfferTimeout(offerId);

  const riderLocation = await getRiderLocation(riderId);
  const eta = calculateOrderEta({
    orderStatus: outcome.order.status,
    pickupLat: outcome.order.pickup_lat,
    pickupLng: outcome.order.pickup_lng,
    dropoffLat: outcome.order.dropoff_lat,
    dropoffLng: outcome.order.dropoff_lng,
    riderLocation,
  });

  await publishOrderEvent(outcome.order.id, 'rider.assigned', {
    status: outcome.order.status,
    dispatch_status: 'ASSIGNED',
    rider_id: riderId,
    offer_type: outcome.offer.offer_type,
    surge_multiplier: Number(outcome.offer.surge_multiplier),
    rider_location: riderLocation,
    eta,
  });

  return {
    offer_id: offerId,
    order_id: outcome.order.id,
    rider_id: riderId,
    status: 'ACCEPTED',
    offer_type: outcome.offer.offer_type,
    detour_km: outcome.offer.detour_km !== null ? Number(outcome.offer.detour_km) : null,
    surge_multiplier: Number(outcome.offer.surge_multiplier),
    order: {
      id: outcome.order.id,
      status: outcome.order.status,
      total: Number(outcome.order.total),
      rider_id: outcome.order.rider_id,
      dispatch_status: outcome.order.dispatch_status,
      assigned_at: outcome.order.assigned_at,
    },
    eta,
  };
}

/**
 * Allows a rider to explicitly reject an active offer, triggering immediate re-dispatch via outbox.
 */
async function rejectOffer({ riderId, offerId }) {
  const lookups = await query(
    `SELECT id, order_id, rider_id FROM dispatch_offers WHERE id = ? LIMIT 1`,
    [offerId]
  );
  if (lookups.length === 0) {
    throw new AppError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found');
  }
  const lookup = lookups[0];
  if (lookup.rider_id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'This dispatch offer does not belong to the specified rider');
  }

  const outbox = await withTransaction(async (conn) => {
    const [res] = await conn.execute(
      `UPDATE dispatch_offers
       SET status = 'REJECTED', responded_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND status = 'PENDING' AND expires_at > UTC_TIMESTAMP(3)`,
      [offerId]
    );
    if (res.affectedRows === 0) return null;
    const payload = { reason: 'rejected', retryCount: 0 };
    const outboxId = await insertOutboxEvent(conn, {
      eventType: 'DISPATCH_ORDER',
      aggregateId: lookup.order_id,
      payload,
    });
    return { outboxId, payload };
  });

  if (!outbox) {
    throw new AppError(409, 'OFFER_NOT_ACTIVE', 'Offer is no longer pending');
  }

  await cancelOfferTimeout(offerId);
  await publishOutboxEventNow(outbox.outboxId, {
    eventType: 'DISPATCH_ORDER',
    aggregateId: lookup.order_id,
    payload: outbox.payload,
  });

  return {
    offer_id: offerId,
    order_id: lookup.order_id,
    rider_id: riderId,
    status: 'REJECTED',
  };
}

/**
 * Expires a pending offer (called by delayed BullMQ timeout worker) and queues next candidate via outbox.
 */
async function expireOffer(offerId, orderId) {
  const expired = await withTransaction(async (conn) => {
    const [orders] = await conn.execute(
      `SELECT id, status, rider_id FROM orders WHERE id = ? FOR UPDATE`,
      [orderId]
    );
    if (orders.length === 0) return { shouldRedispatch: false, reason: 'order_not_found' };

    const [offers] = await conn.execute(
      `SELECT id, status, (expires_at <= UTC_TIMESTAMP(3)) AS is_expired
       FROM dispatch_offers WHERE id = ? FOR UPDATE`,
      [offerId]
    );
    if (offers.length === 0) return { shouldRedispatch: false, reason: 'offer_not_found' };

    const offer = offers[0];
    if (offer.status !== 'PENDING') {
      return { shouldRedispatch: false, reason: `offer_already_${offer.status.toLowerCase()}` };
    }

    if (Number(offer.is_expired) !== 1) {
      return { shouldRedispatch: false, reason: 'not_yet_expired' };
    }

    await conn.execute(
      `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = UTC_TIMESTAMP(3) WHERE id = ?`,
      [offerId]
    );

    const order = orders[0];
    if (order.status === 'READY' && order.rider_id === null) {
      const payload = { reason: 'timeout', retryCount: 0 };
      const outboxId = await insertOutboxEvent(conn, {
        eventType: 'DISPATCH_ORDER',
        aggregateId: orderId,
        payload,
      });
      return { shouldRedispatch: true, reason: 'expired', outbox: { outboxId, payload } };
    }
    return { shouldRedispatch: false, reason: 'expired' };
  });

  if (expired.shouldRedispatch) {
    await publishOrderEvent(orderId, 'offer.expired', {
      offer_id: offerId,
      status: 'READY',
    });
    await publishOutboxEventNow(expired.outbox.outboxId, {
      eventType: 'DISPATCH_ORDER',
      aggregateId: orderId,
      payload: expired.outbox.payload,
    });
  }

  return expired;
}

/**
 * Eval hook contract: GET /api/riders/:id/offers
 * Returns { offers: [{ offer_id, order_id, status, distance_km, offer_type, detour_km, surge_multiplier, expires_at }] }
 */
async function getOffersForRider(riderId, { includeAll = false } = {}) {
  const sql = includeAll
    ? `SELECT id AS offer_id, order_id, status, distance_km, offer_type, detour_km, surge_multiplier,
              attempt_number, offered_at, expires_at, responded_at
       FROM dispatch_offers
       WHERE rider_id = ?
       ORDER BY offered_at DESC`
    : `SELECT id AS offer_id, order_id, status, distance_km, offer_type, detour_km, surge_multiplier,
              attempt_number, offered_at, expires_at
       FROM dispatch_offers
       WHERE rider_id = ? AND status = 'PENDING' AND expires_at > UTC_TIMESTAMP(3)
       ORDER BY offered_at DESC`;

  const rows = await query(sql, [riderId]);
  return rows.map((row) => ({
    offer_id: row.offer_id,
    order_id: row.order_id,
    status: row.status,
    distance_km: Number(row.distance_km),
    offer_type: row.offer_type,
    detour_km: row.detour_km !== null ? Number(row.detour_km) : null,
    surge_multiplier: Number(row.surge_multiplier),
    attempt_number: row.attempt_number,
    offered_at: row.offered_at,
    expires_at: row.expires_at,
  }));
}

module.exports = {
  selectBestCandidate,
  dispatchNextOffer,
  acceptOffer,
  rejectOffer,
  expireOffer,
  getOffersForRider,
};
