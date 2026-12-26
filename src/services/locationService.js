const { getRedisClient } = require('../config/redis');
const { query } = require('../config/db');
const config = require('../config/env');

const GEO_KEY = 'riders:geo';
const LAST_SEEN_KEY = 'riders:last_seen';
const META_PREFIX = 'rider:meta:';

function getMetaKey(riderId) {
  return `${META_PREFIX}${riderId}`;
}

/**
 * High-frequency rider location write: pure Redis pipeline (no MySQL write per ping).
 */
async function updateRiderLocation(riderId, { lat, lng, heading = null, speed = null, timestampMs = Date.now() }) {
  const redis = getRedisClient();
  const metaKey = getMetaKey(riderId);
  const ttlSeconds = Math.max(config.RIDER_OFFLINE_SECONDS * 2, 120);

  const pipeline = redis.pipeline();
  // Redis GEOADD expects longitude before latitude!
  pipeline.geoadd(GEO_KEY, lng, lat, riderId);
  pipeline.zadd(LAST_SEEN_KEY, timestampMs, riderId);
  pipeline.hset(metaKey, {
    lat: String(lat),
    lng: String(lng),
    heading: heading !== null && heading !== undefined ? String(heading) : '',
    speed: speed !== null && speed !== undefined ? String(speed) : '',
    updated_at: String(timestampMs),
  });
  pipeline.expire(metaKey, ttlSeconds);
  await pipeline.exec();

  return {
    rider_id: riderId,
    lat,
    lng,
    heading,
    speed,
    updated_at: new Date(timestampMs).toISOString(),
  };
}

/**
 * Returns rider's latest location only if seen within offline window (default 60s).
 */
async function getRiderLocation(riderId, { allowStale = false } = {}) {
  const redis = getRedisClient();
  let score;
  let meta;
  let timer;
  try {
    [score, meta] = await Promise.race([
      Promise.all([
        redis.zscore(LAST_SEEN_KEY, riderId),
        redis.hgetall(getMetaKey(riderId)),
      ]),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Redis getRiderLocation timed out')), 1000);
        if (timer.unref) timer.unref();
      }),
    ]);
  } catch (_err) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!score) {
    return null;
  }

  const lastSeenMs = Number(score);
  const ageSeconds = Math.max(0, (Date.now() - lastSeenMs) / 1000);
  const isOnline = ageSeconds <= config.RIDER_OFFLINE_SECONDS;

  if (!allowStale && !isOnline) {
    return null;
  }

  let lat = meta && meta.lat ? Number(meta.lat) : null;
  let lng = meta && meta.lng ? Number(meta.lng) : null;

  if (lat === null || lng === null) {
    const pos = await redis.geopos(GEO_KEY, riderId);
    if (pos && pos[0]) {
      lng = Number(pos[0][0]);
      lat = Number(pos[0][1]);
    } else {
      return null;
    }
  }

  return {
    rider_id: riderId,
    lat,
    lng,
    heading: meta && meta.heading ? Number(meta.heading) : null,
    speed: meta && meta.speed ? Number(meta.speed) : null,
    is_online: isOnline,
    age_seconds: Math.round(ageSeconds * 10) / 10,
    updated_at: new Date(lastSeenMs).toISOString(),
  };
}

/**
 * Queries Redis GEO for nearest riders within radius, filtering out riders
 * silent for longer than RIDER_OFFLINE_SECONDS (60s).
 */
async function findNearbyOnlineRiders({
  lat,
  lng,
  radiusKm = config.DISPATCH_RADIUS_KM,
  count = 50,
  excludeRiderIds = [],
}) {
  const redis = getRedisClient();
  const excludeSet = new Set(excludeRiderIds);
  const cutoffMs = Date.now() - config.RIDER_OFFLINE_SECONDS * 1000;

  // Redis GEOSEARCH returns [member, distanceKm, [lng, lat]]
  const results = await redis.geosearch(
    GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    count,
    'WITHDIST',
    'WITHCOORD'
  );

  if (!results || results.length === 0) {
    return [];
  }

  const candidates = [];
  const scorePipeline = redis.pipeline();
  for (const row of results) {
    const riderId = row[0];
    if (excludeSet.has(riderId)) continue;
    scorePipeline.zscore(LAST_SEEN_KEY, riderId);
    candidates.push({
      rider_id: riderId,
      distance_km: Number(row[1]),
      lng: Number(row[2][0]),
      lat: Number(row[2][1]),
    });
  }

  if (candidates.length === 0) {
    return [];
  }

  const scores = await scorePipeline.exec();
  const onlineRiders = [];
  const staleRiderIds = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const [, rawScore] = scores[i];
    const lastSeenMs = rawScore ? Number(rawScore) : 0;
    if (lastSeenMs >= cutoffMs) {
      onlineRiders.push({
        ...candidates[i],
        last_seen_at: new Date(lastSeenMs).toISOString(),
      });
    } else {
      staleRiderIds.push(candidates[i].rider_id);
    }
  }

  // Lazy pruning of stale riders encountered during queries
  if (staleRiderIds.length > 0) {
    const prunePipe = redis.pipeline();
    prunePipe.zrem(GEO_KEY, ...staleRiderIds);
    prunePipe.zrem(LAST_SEEN_KEY, ...staleRiderIds);
    prunePipe.exec().catch(() => {});
  }

  return onlineRiders;
}

/**
 * Periodic sweep removes riders silent for > RIDER_OFFLINE_SECONDS from Redis GEO
 * and updates is_online flag in MySQL.
 */
async function sweepOfflineRiders() {
  const redis = getRedisClient();
  const cutoffMs = Date.now() - config.RIDER_OFFLINE_SECONDS * 1000;
  const staleRiderIds = await redis.zrangebyscore(LAST_SEEN_KEY, '-inf', cutoffMs);

  if (!staleRiderIds || staleRiderIds.length === 0) {
    return 0;
  }

  const pipe = redis.pipeline();
  pipe.zrem(GEO_KEY, ...staleRiderIds);
  pipe.zrem(LAST_SEEN_KEY, ...staleRiderIds);
  await pipe.exec();

  const placeholders = staleRiderIds.map(() => '?').join(',');
  await query(
    `UPDATE riders SET is_online = 0 WHERE id IN (${placeholders})`,
    staleRiderIds
  );

  return staleRiderIds.length;
}

async function clearRiderLocations() {
  const redis = getRedisClient();
  const members = await redis.zrange(LAST_SEEN_KEY, 0, -1);
  const pipe = redis.pipeline();
  pipe.del(GEO_KEY);
  pipe.del(LAST_SEEN_KEY);
  for (const id of members) {
    pipe.del(getMetaKey(id));
  }
  await pipe.exec();
}

module.exports = {
  GEO_KEY,
  LAST_SEEN_KEY,
  updateRiderLocation,
  getRiderLocation,
  findNearbyOnlineRiders,
  sweepOfflineRiders,
  clearRiderLocations,
};
