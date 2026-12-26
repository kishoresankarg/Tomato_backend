const dotenv = require('dotenv');
const { z } = require('zod');

dotenv.config();

const boolString = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === 'boolean') return val;
    return val.toLowerCase() === 'true' || val === '1';
  });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),

  DB_HOST: z.string().min(1).default('127.0.0.1'),
  DB_PORT: z.coerce.number().int().positive().default(3307),
  DB_USER: z.string().min(1).default('tomato'),
  DB_PASSWORD: z.string().default('tomato_pass'),
  DB_NAME: z.string().min(1).default('tomato_live'),
  DB_POOL_SIZE: z.coerce.number().int().positive().default(15),
  DB_SSL: boolString.default(false),
  DB_SSL_REJECT_UNAUTHORIZED: boolString.default(true),
  DB_SSL_CA: z.string().optional().default(''),

  REDIS_URL: z.string().optional().default(''),
  REDIS_HOST: z.string().min(1).default('127.0.0.1'),
  REDIS_PORT: z.coerce.number().int().positive().default(6379),
  REDIS_PASSWORD: z.string().optional().default(''),
  REDIS_TLS: boolString.default(false),

  JWT_SECRET: z.string().min(16).default('tomato_live_dev_jwt_secret_2026_change_in_prod'),
  JWT_EXPIRES_IN: z.string().default('24h'),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  AUTO_ACCEPT_ON_PAYMENT: boolString.default(true),

  RIDER_OFFLINE_SECONDS: z.coerce.number().int().positive().default(60),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_MAX_RADIUS_KM: z.coerce.number().positive().default(25),
  OFFER_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  DISPATCH_RETRY_DELAY_MS: z.coerce.number().int().positive().default(3000),
  DISPATCH_MAX_RETRIES: z.coerce.number().int().nonnegative().default(5),
  OUTBOX_POLL_MS: z.coerce.number().int().positive().default(2000),

  // Bonus: Route-compatible batching
  ENABLE_BATCHING: boolString.default(true),
  BATCH_PICKUP_MAX_KM: z.coerce.number().positive().default(1.5),
  BATCH_DETOUR_MAX_KM: z.coerce.number().positive().default(2.0),

  // Bonus: Surge-aware assignment
  ENABLE_SURGE_ASSIGNMENT: boolString.default(true),
  SURGE_RATIO_THRESHOLD: z.coerce.number().positive().default(1.5),

  // Bonus: API rate limiting
  ENABLE_RATE_LIMIT: boolString.default(true),
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_GENERAL_MAX: z.coerce.number().int().positive().default(600),
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_LOCATION_MAX: z.coerce.number().int().positive().default(1200),

  SSE_HEARTBEAT_MS: z.coerce.number().int().positive().default(15000),
  AVG_RIDER_SPEED_KMH: z.coerce.number().positive().default(25),
  ROAD_DISTANCE_FACTOR: z.coerce.number().positive().default(1.3),

  ENABLE_EVAL_HOOKS: boolString.default(false),

  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().default('gemini-2.0-flash'),

  START_WORKERS: boolString.default(true),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(10),
  AUTO_MIGRATE: boolString.default(true),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error(
    'Invalid environment configuration:',
    parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
  );
  process.exit(1);
}

const config = parsed.data;

if (config.NODE_ENV === 'production') {
  if (
    config.JWT_SECRET.includes('change_in_prod') ||
    config.JWT_SECRET.includes('change-me') ||
    config.JWT_SECRET.length < 32
  ) {
    console.error('Refusing to start in production with weak/default JWT_SECRET (min 32 chars required).');
    process.exit(1);
  }
}

module.exports = config;
