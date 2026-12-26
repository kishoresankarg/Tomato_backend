const express = require('express');
const { z } = require('zod');
const { authenticate, authorize } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/errors');
const { getRedisClient } = require('../config/redis');
const { query } = require('../config/db');
const { updateRiderLocation } = require('../services/locationService');
const {
  acceptOffer,
  rejectOffer,
  getOffersForRider,
} = require('../services/dispatchService');
const { broadcastRiderLocationToOrders } = require('../services/orderService');

const router = express.Router();

const riderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const offerParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

const locationBodySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  heading: z.coerce.number().min(0).max(360).optional(),
  speed: z.coerce.number().min(0).max(200).optional(),
});

const offersQuerySchema = z.object({
  include_all: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

function assertMatchingRider(req, riderId) {
  if (req.user.role === 'admin') return;
  if (req.user.role === 'rider' && req.user.riderId === riderId) return;
  throw new AppError(403, 'FORBIDDEN', 'You can only act on behalf of your own rider profile');
}

router.post(
  '/:id/location',
  authenticate(),
  authorize('rider', 'admin'),
  validate({ params: riderIdParamsSchema, body: locationBodySchema }),
  asyncHandler(async (req, res) => {
    const riderId = req.params.id;
    assertMatchingRider(req, riderId);

    const location = await updateRiderLocation(riderId, {
      lat: req.body.lat,
      lng: req.body.lng,
      heading: req.body.heading ?? null,
      speed: req.body.speed ?? null,
    });

    // Throttled DB presence sync: at most once per 60s per rider to keep 5s pings off MySQL
    const redis = getRedisClient();
    const shouldSync = await redis.set(`rider:online_sync:${riderId}`, '1', 'EX', 60, 'NX');
    if (shouldSync === 'OK') {
      await query(
        `UPDATE riders SET is_online = 1, last_seen_at = UTC_TIMESTAMP(3) WHERE id = ?`,
        [riderId]
      );
    }

    // Push live ETA & location updates to any active assigned orders
    const notifiedOrders = await broadcastRiderLocationToOrders(riderId, location);

    res.status(200).json({
      ...location,
      notified_orders: notifiedOrders,
    });
  })
);

// Eval hook: GET /api/riders/:id/offers -> { offers: [{ offer_id, order_id, ... }] }
router.get(
  '/:id/offers',
  authenticate(),
  authorize('rider', 'admin'),
  validate({ params: riderIdParamsSchema, query: offersQuerySchema }),
  asyncHandler(async (req, res) => {
    const riderId = req.params.id;
    assertMatchingRider(req, riderId);

    const offers = await getOffersForRider(riderId, { includeAll: req.query.include_all });
    res.status(200).json({ offers });
  })
);

router.post(
  '/:id/offers/:offerId/accept',
  authenticate(),
  authorize('rider', 'admin'),
  validate({ params: offerParamsSchema }),
  asyncHandler(async (req, res) => {
    const { id: riderId, offerId } = req.params;
    assertMatchingRider(req, riderId);

    const result = await acceptOffer({ riderId, offerId });
    res.status(200).json(result);
  })
);

router.post(
  '/:id/offers/:offerId/reject',
  authenticate(),
  authorize('rider', 'admin'),
  validate({ params: offerParamsSchema }),
  asyncHandler(async (req, res) => {
    const { id: riderId, offerId } = req.params;
    assertMatchingRider(req, riderId);

    const result = await rejectOffer({ riderId, offerId });
    res.status(200).json(result);
  })
);

module.exports = router;
