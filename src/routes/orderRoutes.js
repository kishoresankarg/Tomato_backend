const express = require('express');
const { z } = require('zod');
const config = require('../config/env');
const { authenticate, authorize } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../utils/asyncHandler');
const {
  createOrder,
  getOrderById,
  transitionOrderStatus,
} = require('../services/orderService');
const { sendSseEvent, subscribeOrderStream } = require('../services/realtimeService');

const router = express.Router();

const itemSchema = z.object({
  name: z.string().min(1).max(160),
  quantity: z.coerce.number().int().min(1).max(100),
  price: z.coerce.number().nonnegative(),
});

const coordSchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(itemSchema).min(1),
  dropoff: coordSchema.optional(),
  total: z.coerce.number().nonnegative().optional(),
});

const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const updateStatusSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(255).optional(),
});

router.post(
  '/',
  authenticate(),
  authorize('customer', 'admin'),
  validate({ body: createOrderSchema }),
  asyncHandler(async (req, res) => {
    const idempotencyKey = req.header('Idempotency-Key') || req.header('idempotency-key');
    const { order, replayed } = await createOrder({
      customerId: req.user.id,
      restaurantId: req.body.restaurant_id,
      items: req.body.items,
      dropoff: req.body.dropoff || null,
      totalOverride: req.body.total,
      idempotencyKey,
    });

    if (replayed) {
      res.setHeader('Idempotent-Replay', 'true');
      return res.status(200).json(order);
    }
    return res.status(201).json(order);
  })
);

router.get(
  '/:id',
  authenticate(),
  validate({ params: orderIdParamsSchema }),
  asyncHandler(async (req, res) => {
    const order = await getOrderById(req.params.id, req.user);
    res.status(200).json(order);
  })
);

router.post(
  '/:id/status',
  authenticate(),
  validate({ params: orderIdParamsSchema, body: updateStatusSchema }),
  asyncHandler(async (req, res) => {
    const order = await transitionOrderStatus({
      orderId: req.params.id,
      targetStatus: req.body.status,
      user: req.user,
      reason: req.body.reason || null,
    });
    res.status(200).json(order);
  })
);

router.get(
  '/:id/track',
  authenticate({ allowQueryToken: true }),
  validate({ params: orderIdParamsSchema }),
  asyncHandler(async (req, res) => {
    // Verify access and load initial state before committing SSE headers
    const order = await getOrderById(req.params.id, req.user, { includeHistory: false });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const unsubscribe = await subscribeOrderStream(order.id, res);

    sendSseEvent(res, 'snapshot', {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      dispatch_status: order.dispatch_status,
      rider_id: order.rider_id,
      rider_location: order.rider_location,
      eta: order.eta,
      timestamp: new Date().toISOString(),
    });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': heartbeat\n\n');
      }
    }, config.SSE_HEARTBEAT_MS);
    if (heartbeat.unref) heartbeat.unref();

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
  })
);

module.exports = router;
