const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const swaggerUi = require('swagger-ui-express');

const config = require('./config/env');
const { captureRawBody } = require('./middleware/rawBody');
const { createRateLimiter } = require('./middleware/rateLimit');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const openapiSpec = require('./docs/openapi');

const healthRoutes = require('./routes/healthRoutes');
const authRoutes = require('./routes/authRoutes');
const orderRoutes = require('./routes/orderRoutes');
const riderRoutes = require('./routes/riderRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const supportRoutes = require('./routes/supportRoutes');
const evalRoutes = require('./routes/evalRoutes');
const opsRoutes = require('./routes/opsRoutes');

function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: false,
    })
  );
  app.use(cors());

  // Parse JSON while retaining exact raw bytes for HMAC webhook verification
  app.use(
    express.json({
      limit: '1mb',
      verify: captureRawBody,
    })
  );

  // OpenAPI documentation at /docs and raw JSON at /docs/json
  app.get('/docs/json', (_req, res) => {
    res.status(200).json(openapiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapiSpec));

  const authLimiter = createRateLimiter({
    bucket: 'auth',
    maxRequests: config.RATE_LIMIT_AUTH_MAX,
  });
  const generalLimiter = createRateLimiter({
    bucket: 'api',
    maxRequests: config.RATE_LIMIT_GENERAL_MAX,
  });
  const locationLimiter = createRateLimiter({
    bucket: 'location',
    maxRequests: config.RATE_LIMIT_LOCATION_MAX,
    keyFn: (req) => req.params?.id || req.ip || 'unknown',
  });

  // Root operational endpoint
  app.get('/', (_req, res) => {
    res.status(200).json({
      project: 'Tomato Live',
      status: 'running',
      message: 'Tomato Live Backend API is operational',
      health: '/api/health',
    });
  });

  // API routes
  app.use('/api/health', healthRoutes);
  app.use('/api/auth', authLimiter, authRoutes);
  app.use('/api/orders', generalLimiter, orderRoutes);
  app.use('/api/riders/:id/location', locationLimiter);
  app.use(
    '/api/riders',
    (req, res, next) => {
      // High-frequency GPS pings use their own dedicated locationLimiter bucket
      if (req.method === 'POST' && /^\/[^/]+\/location\/?$/.test(req.path)) {
        return next();
      }
      return generalLimiter(req, res, next);
    },
    riderRoutes
  );
  app.use('/api/payments', paymentRoutes);
  app.use('/api/support', generalLimiter, supportRoutes);
  app.use('/api/ops', generalLimiter, opsRoutes);
  app.use('/api/eval', evalRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
