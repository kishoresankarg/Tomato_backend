const express = require('express');
const { z } = require('zod');
const { authenticate } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../utils/asyncHandler');
const { calculateAreaSurge } = require('../services/surgeService');

const router = express.Router();

const surgeQuerySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  radius_km: z.coerce.number().positive().max(50).optional(),
});

router.get(
  '/surge',
  authenticate(),
  validate({ query: surgeQuerySchema }),
  asyncHandler(async (req, res) => {
    const surge = await calculateAreaSurge({
      lat: req.query.lat,
      lng: req.query.lng,
      radiusKm: req.query.radius_km,
    });
    res.status(200).json(surge);
  })
);

module.exports = router;
