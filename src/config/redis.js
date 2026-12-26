const Redis = require('ioredis');
const config = require('./env');
const logger = require('./logger');

let commandClient = null;
let pubClient = null;
let subClient = null;

function resolveRedisConnection(overrides = {}) {
  if (config.REDIS_URL) {
    const parsed = new URL(config.REDIS_URL);
    const useTls = parsed.protocol === 'rediss:' || config.REDIS_TLS;
    const opts = {
      host: parsed.hostname,
      port: Number(parsed.port || 6379),
      ...overrides,
    };
    if (parsed.username && parsed.username !== 'default') {
      opts.username = decodeURIComponent(parsed.username);
    }
    if (parsed.password) {
      opts.password = decodeURIComponent(parsed.password);
    }
    if (useTls) {
      opts.tls = {};
    }
    return opts;
  }

  const opts = {
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    ...overrides,
  };
  if (config.REDIS_PASSWORD) {
    opts.password = config.REDIS_PASSWORD;
  }
  if (config.REDIS_TLS) {
    opts.tls = {};
  }
  return opts;
}

function baseOptions(overrides = {}) {
  return resolveRedisConnection({
    lazyConnect: false,
    maxRetriesPerRequest: 3,
    retryStrategy(times) {
      return Math.min(times * 100, 2000);
    },
    ...overrides,
  });
}

function attachErrorLog(client, name) {
  client.on('error', (err) => {
    logger.error(`Redis ${name} client error`, { error: err.message });
  });
}

function getRedisClient() {
  if (!commandClient) {
    commandClient = new Redis(baseOptions());
    attachErrorLog(commandClient, 'command');
  }
  return commandClient;
}

function getPubClient() {
  if (!pubClient) {
    pubClient = new Redis(baseOptions());
    attachErrorLog(pubClient, 'pub');
  }
  return pubClient;
}

function getSubClient() {
  if (!subClient) {
    subClient = new Redis(baseOptions({ maxRetriesPerRequest: null }));
    attachErrorLog(subClient, 'sub');
  }
  return subClient;
}

function createBullMQConnectionOptions() {
  return resolveRedisConnection({
    maxRetriesPerRequest: null,
  });
}

async function pingRedis() {
  const res = await getRedisClient().ping();
  return res === 'PONG';
}

async function closeRedis() {
  const clients = [commandClient, pubClient, subClient].filter(Boolean);
  commandClient = null;
  pubClient = null;
  subClient = null;
  await Promise.all(
    clients.map((client) =>
      client.quit().catch(() => {
        client.disconnect();
      })
    )
  );
}

module.exports = {
  resolveRedisConnection,
  getRedisClient,
  getPubClient,
  getSubClient,
  createBullMQConnectionOptions,
  pingRedis,
  closeRedis,
};
