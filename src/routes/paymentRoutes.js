const express = require('express');
const { z } = require('zod');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../utils/asyncHandler');
const { processPaymentWebhook } = require('../services/paymentService');

const router = express.Router();

const webhookSchema = z.object({
  id: z.string().min(1).max(128),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.coerce.number().nonnegative(),
  }),
});

router.post(
  '/webhook',
  validate({ body: webhookSchema }),
  asyncHandler(async (req, res) => {
    const signatureHeader = req.header('X-Signature') || req.header('x-signature');
    const result = await processPaymentWebhook({
      rawBody: req.rawBody || Buffer.alloc(0),
      signatureHeader,
      event: req.body,
    });
    res.status(200).json(result);
  })
);

module.exports = router;
