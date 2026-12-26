const express = require('express');
const { z } = require('zod');
const { authenticate } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../utils/asyncHandler');
const { askSupport } = require('../services/supportService');

const router = express.Router();

const supportAskSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(500),
});

router.post(
  '/ask',
  authenticate(),
  validate({ body: supportAskSchema }),
  asyncHandler(async (req, res) => {
    const result = await askSupport({
      question: req.body.question,
      orderId: req.body.order_id,
      user: req.user,
    });
    res.status(200).json(result);
  })
);

module.exports = router;
