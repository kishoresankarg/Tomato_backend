const fs = require('fs');
const mysql = require('mysql2/promise');
const config = require('./env');
const logger = require('./logger');

let pool = null;

function buildSslConfig() {
  if (!config.DB_SSL) {
    return undefined;
  }
  const ssl = {
    minVersion: 'TLSv1.2',
    rejectUnauthorized: config.DB_SSL_REJECT_UNAUTHORIZED,
  };
  if (config.DB_SSL_CA) {
    ssl.ca = fs.existsSync(config.DB_SSL_CA)
      ? fs.readFileSync(config.DB_SSL_CA, 'utf8')
      : config.DB_SSL_CA.replace(/\\n/g, '\n');
  }
  return ssl;
}

function getPool() {
  if (!pool) {
    const poolConfig = {
      host: config.DB_HOST,
      port: config.DB_PORT,
      user: config.DB_USER,
      password: config.DB_PASSWORD,
      database: config.DB_NAME,
      waitForConnections: true,
      connectionLimit: config.DB_POOL_SIZE,
      queueLimit: 0,
      timezone: 'Z',
      decimalNumbers: true,
      multipleStatements: false,
    };
    const ssl = buildSslConfig();
    if (ssl) {
      poolConfig.ssl = ssl;
    }
    pool = mysql.createPool(poolConfig);
  }
  return pool;
}

async function query(sql, params = []) {
  const [rows] = await getPool().execute(sql, params);
  return rows;
}

/**
 * Runs a function inside a MySQL transaction with automatic retry on
 * transient deadlock (ER_LOCK_DEADLOCK / 1213) or lock wait timeout (1205).
 */
async function withTransaction(fn, maxRetries = 3) {
  let attempt = 0;
  while (true) {
    attempt += 1;
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const result = await fn(connection);
      await connection.commit();
      return result;
    } catch (err) {
      await connection.rollback().catch(() => {});
      const isTransientLockError =
        err && (err.errno === 1213 || err.errno === 1205 || err.code === 'ER_LOCK_DEADLOCK');
      if (isTransientLockError && attempt < maxRetries) {
        logger.warn('Retrying transaction after transient lock error', {
          attempt,
          code: err.code,
          errno: err.errno,
        });
        await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
        continue;
      }
      throw err;
    } finally {
      connection.release();
    }
  }
}

async function pingDb() {
  await getPool().query('SELECT 1');
  return true;
}

async function closeDb() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = {
  getPool,
  query,
  withTransaction,
  pingDb,
  closeDb,
};
