const config = require('../config/env');

const EARTH_RADIUS_KM = 6371;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

function round(value, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Calculates sensible ETA based on order stage and rider location.
 */
function calculateOrderEta({
  orderStatus,
  pickupLat,
  pickupLng,
  dropoffLat,
  dropoffLng,
  riderLocation = null,
  speedKmh = config.AVG_RIDER_SPEED_KMH,
  roadFactor = config.ROAD_DISTANCE_FACTOR,
  now = new Date(),
}) {
  if (orderStatus === 'DELIVERED') {
    return {
      distance_km: 0,
      eta_minutes: 0,
      eta_at: now.toISOString(),
      leg: 'completed',
    };
  }
  if (orderStatus === 'CANCELLED') {
    return null;
  }

  let distanceKm = 0;
  let bufferMinutes = 0;
  let leg = 'prep';

  const pickupToDropoffKm = haversineKm(pickupLat, pickupLng, dropoffLat, dropoffLng) * roadFactor;

  if (orderStatus === 'PLACED') {
    distanceKm = pickupToDropoffKm;
    bufferMinutes = 12;
    leg = 'awaiting_acceptance';
  } else if (orderStatus === 'ACCEPTED') {
    distanceKm = pickupToDropoffKm;
    bufferMinutes = 8;
    leg = 'preparing';
  } else if (orderStatus === 'READY') {
    if (riderLocation) {
      const riderToPickupKm =
        haversineKm(riderLocation.lat, riderLocation.lng, pickupLat, pickupLng) * roadFactor;
      distanceKm = riderToPickupKm + pickupToDropoffKm;
      bufferMinutes = 2;
      leg = 'rider_to_restaurant';
    } else {
      distanceKm = pickupToDropoffKm;
      bufferMinutes = 6;
      leg = 'awaiting_rider';
    }
  } else if (orderStatus === 'PICKED_UP') {
    if (riderLocation) {
      distanceKm =
        haversineKm(riderLocation.lat, riderLocation.lng, dropoffLat, dropoffLng) * roadFactor;
    } else {
      distanceKm = pickupToDropoffKm;
    }
    bufferMinutes = 1;
    leg = 'en_route_to_customer';
  }

  const travelMinutes = (distanceKm / Math.max(speedKmh, 1)) * 60;
  const totalMinutes = Math.max(1, Math.ceil(travelMinutes + bufferMinutes));
  const etaAt = new Date(now.getTime() + totalMinutes * 60 * 1000);

  return {
    distance_km: round(distanceKm, 2),
    eta_minutes: totalMinutes,
    eta_at: etaAt.toISOString(),
    leg,
  };
}

/**
 * Evaluates route compatibility for batching a second order onto a rider
 * currently carrying one active order. Returns pickup separation and extra detour km.
 */
function calculateBatchCompatibility({
  activeOrder,
  newOrder,
  riderLocation = null,
}) {
  const pickupDistanceKm = haversineKm(
    Number(activeOrder.pickup_lat),
    Number(activeOrder.pickup_lng),
    Number(newOrder.pickup_lat),
    Number(newOrder.pickup_lng)
  );

  // Use rider location as origin if available, otherwise first pickup
  const originLat = riderLocation ? riderLocation.lat : Number(activeOrder.pickup_lat);
  const originLng = riderLocation ? riderLocation.lng : Number(activeOrder.pickup_lng);

  const directActiveKm = haversineKm(
    originLat,
    originLng,
    Number(activeOrder.dropoff_lat),
    Number(activeOrder.dropoff_lng)
  );
  const directNewKm = haversineKm(
    Number(newOrder.pickup_lat),
    Number(newOrder.pickup_lng),
    Number(newOrder.dropoff_lat),
    Number(newOrder.dropoff_lng)
  );

  // Best combined dropoff sequence after picking up new order
  const seq1Km =
    haversineKm(originLat, originLng, Number(newOrder.pickup_lat), Number(newOrder.pickup_lng)) +
    haversineKm(Number(newOrder.pickup_lat), Number(newOrder.pickup_lng), Number(activeOrder.dropoff_lat), Number(activeOrder.dropoff_lng)) +
    haversineKm(Number(activeOrder.dropoff_lat), Number(activeOrder.dropoff_lng), Number(newOrder.dropoff_lat), Number(newOrder.dropoff_lng));

  const seq2Km =
    haversineKm(originLat, originLng, Number(newOrder.pickup_lat), Number(newOrder.pickup_lng)) +
    haversineKm(Number(newOrder.pickup_lat), Number(newOrder.pickup_lng), Number(newOrder.dropoff_lat), Number(newOrder.dropoff_lng)) +
    haversineKm(Number(newOrder.dropoff_lat), Number(newOrder.dropoff_lng), Number(activeOrder.dropoff_lat), Number(activeOrder.dropoff_lng));

  const bestCombinedKm = Math.min(seq1Km, seq2Km);
  const detourKm = Math.max(0, bestCombinedKm - Math.max(directActiveKm, directNewKm));

  return {
    pickup_distance_km: round(pickupDistanceKm, 3),
    detour_km: round(detourKm, 3),
  };
}

module.exports = {
  haversineKm,
  calculateOrderEta,
  calculateBatchCompatibility,
  round,
};
