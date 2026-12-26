const { getRedisClient } = require('../config/redis');
const config = require('../config/env');
const { verifyToken } = require('../utils/jwt');
const { AppError } = require('../utils/errors');
const logger = require('../config/logger');

/**
 * Resolves a rate-limit client identifier per authenticated user (never lumping
 * distinct users behind the same proxy/localhost IP into one bucket).
 */
function defaultKeyFn(req) {
  if (req.user && req.user.id) {
    return `user:${req.user.id}`;
  }
  const authHeader = req.headers && req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) {
      try {
        const payload = verifyToken(token);
        if (payload && payload.sub) {
          return `user:${payload.sub}`;
        }
      } catch (_err) {
        // Invalid token falls back to IP bucket
      }
    }
  }
  return `ip:${req.ip || 'unknown'}`;
}

/**
 * Redis-backed fixed-window rate limiter.
 * Fails open if Redis is temporarily unavailable so transient cache blips
 * don't cause total API downtime.
 */
function createRateLimiter({
  bucket,
  maxRequests,
  windowSeconds = config.RATE_LIMIT_WINDOW_SECONDS,
  keyFn = defaultKeyFn,
}) {
  return async (req, res, next) => {
    if (!config.ENABLE_RATE_LIMIT) {
      return next();
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const windowId = Math.floor(nowSec / windowSeconds);
    const resetAt = (windowId + 1) * windowSeconds;
    const clientKey = String(keyFn(req));
    const redisKey = `ratelimit:${bucket}:${clientKey}:${windowId}`;

    try {
      const redis = getRedisClient();
      const count = await redis.incr(redisKey);
      if (count === 1) {
        await redis.expire(redisKey, windowSeconds + 2);
      }

      const remaining = Math.max(0, maxRequests - count);
      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      res.setHeader('X-RateLimit-Reset', String(resetAt));

      if (count > maxRequests) {
        const retryAfter = Math.max(1, resetAt - nowSec);
        res.setHeader('Retry-After', String(retryAfter));
        return next(
          new AppError(
            429,
            'RATE_LIMIT_EXCEEDED',
            `Rate limit exceeded for ${bucket}. Retry after ${retryAfter}s.`,
            { limit: maxRequests, window_seconds: windowSeconds, retry_after_seconds: retryAfter }
          )
        );
      }

      return next();
    } catch (err) {
      logger.warn('Rate limiter skipped due to Redis error', { bucket, error: err.message });
      return next();
    }
  };
}

module.exports = { createRateLimiter, defaultKeyFn };
