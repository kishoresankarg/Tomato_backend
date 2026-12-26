const fs = require('fs');
const path = require('path');
const { getPool, closeDb } = require('../src/config/db');
const logger = require('../src/config/logger');

const INCREMENTAL_COLUMNS = [
  {
    table: 'dispatch_offers',
    column: 'offer_type',
    ddl: "ALTER TABLE dispatch_offers ADD COLUMN offer_type ENUM('SINGLE', 'BATCH') NOT NULL DEFAULT 'SINGLE' AFTER distance_km",
  },
  {
    table: 'dispatch_offers',
    column: 'detour_km',
    ddl: 'ALTER TABLE dispatch_offers ADD COLUMN detour_km DECIMAL(8, 3) NULL AFTER offer_type',
  },
  {
    table: 'dispatch_offers',
    column: 'surge_multiplier',
    ddl: 'ALTER TABLE dispatch_offers ADD COLUMN surge_multiplier DECIMAL(4, 2) NOT NULL DEFAULT 1.00 AFTER detour_km',
  },
];

async function ensureColumn(pool, { table, column, ddl }) {
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS cnt
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  if (Number(rows[0].cnt) === 0) {
    await pool.query(ddl);
    logger.info('Added schema column', { table, column });
  }
}

async function runMigrations() {
  const schemaPath = path.join(__dirname, '..', 'src', 'db', 'schema.sql');
  const sqlContent = fs.readFileSync(schemaPath, 'utf8');

  const statements = sqlContent
    .split(/;\s*(?:\r?\n|$)/)
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);

  const pool = getPool();
  for (const stmt of statements) {
    await pool.query(stmt);
  }

  for (const col of INCREMENTAL_COLUMNS) {
    await ensureColumn(pool, col);
  }

  logger.info('Database migrations completed', { statementsExecuted: statements.length });
}

if (require.main === module) {
  runMigrations()
    .then(async () => {
      await closeDb();
      process.exit(0);
    })
    .catch(async (err) => {
      logger.error('Migration failed', { error: err.message, stack: err.stack });
      await closeDb().catch(() => {});
      process.exit(1);
    });
}

module.exports = { runMigrations };
