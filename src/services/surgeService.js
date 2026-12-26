const { query } = require('../config/db');
const config = require('../config/env');
const { findNearbyOnlineRiders } = require('./locationService');
const { haversineKm, round } = require('../utils/geo');

function computeSurgeMultiplier(ratio) {
  if (ratio < config.SURGE_RATIO_THRESHOLD) return 1.0;
  if (ratio < config.SURGE_RATIO_THRESHOLD * 1.5) return 1.25;
  if (ratio < config.SURGE_RATIO_THRESHOLD * 2.5) return 1.5;
  return 2.0;
}

/**
 * Computes real-time demand/supply ratio around a coordinate.
 * Demand = unassigned READY orders in radius.
 * Supply = online riders with spare capacity in radius.
 */
async function calculateAreaSurge({ lat, lng, radiusKm = config.DISPATCH_RADIUS_KM }) {
  const [pendingOrders, nearbyRiders] = await Promise.all([
    query(
      `SELECT id, pickup_lat, pickup_lng
       FROM orders
       WHERE status = 'READY' AND rider_id IS NULL`
    ),
    findNearbyOnlineRiders({ lat, lng, radiusKm, count: 200 }),
  ]);

  const demand = pendingOrders.filter(
    (o) => haversineKm(lat, lng, Number(o.pickup_lat), Number(o.pickup_lng)) <= radiusKm
  ).length;

  let supply = 0;
  if (nearbyRiders.length > 0) {
    const ids = nearbyRiders.map((r) => r.rider_id);
    const placeholders = ids.map(() => '?').join(',');
    const availableRows = await query(
      `SELECT COUNT(*) AS cnt FROM riders
       WHERE id IN (${placeholders}) AND active_orders_count < capacity`,
      ids
    );
    supply = Number(availableRows[0]?.cnt || 0);
  }

  const ratio = round(demand / Math.max(supply, 1), 2);
  const multiplier = computeSurgeMultiplier(ratio);
  const isSurge = multiplier > 1.0;

  return {
    lat,
    lng,
    radius_km: radiusKm,
    demand_orders: demand,
    supply_riders: supply,
    demand_supply_ratio: ratio,
    surge_multiplier: multiplier,
    is_surge: isSurge,
    recommended_radius_km: isSurge ? config.DISPATCH_MAX_RADIUS_KM : radiusKm,
    computed_at: new Date().toISOString(),
  };
}

module.exports = {
  computeSurgeMultiplier,
  calculateAreaSurge,
};
