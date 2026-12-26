const express = require('express');
const { z } = require('zod');
const config = require('../config/env');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../utils/asyncHandler');
const { AppError } = require('../utils/errors');
const { createEvalActors } = require('../services/evalService');

const router = express.Router();

const actorsSchema = z.object({
  riders: z.coerce.number().int().min(0).max(500).default(0),
  restaurants: z.coerce.number().int().min(0).max(100).default(0),
  customers: z.coerce.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.coerce.number().min(-90).max(90),
      lng: z.coerce.number().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.coerce.number().int().min(1).max(10).default(2),
});

router.use((_req, _res, next) => {
  if (!config.ENABLE_EVAL_HOOKS) {
    return next(new AppError(404, 'NOT_FOUND', 'Eval endpoints are disabled'));
  }
  return next();
});

router.post(
  '/actors',
  validate({ body: actorsSchema }),
  asyncHandler(async (req, res) => {
    const actors = await createEvalActors(req.body);
    res.status(201).json(actors);
  })
);

module.exports = router;
