const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { withTransaction } = require('../config/db');
const { signToken } = require('../utils/jwt');

function jitter(base, maxOffsetDeg = 0.004) {
  return Number((base + (Math.random() * 2 - 1) * maxOffsetDeg).toFixed(6));
}

/**
 * Eval test hook: POST /api/eval/actors
 * Input: { riders, restaurants, customers, near: { lat, lng }, rider_capacity }
 * Output: { riders: [{ id, token, capacity }], restaurants: [{ id, token }], customers: [{ id, token }] }
 */
async function createEvalActors({
  riders: riderCount = 0,
  restaurants: restaurantCount = 0,
  customers: customerCount = 0,
  near = { lat: 12.9716, lng: 77.5946 },
  rider_capacity: riderCapacity = 2,
}) {
  const passwordHash = await bcrypt.hash(crypto.randomBytes(12).toString('hex'), 6);
  const batchTag = crypto.randomBytes(4).toString('hex');

  return withTransaction(async (conn) => {
    const riders = [];
    for (let i = 0; i < riderCount; i += 1) {
      const userId = crypto.randomUUID();
      const riderId = crypto.randomUUID();
      const email = `eval-rider-${batchTag}-${i}@tomato.test`;
      await conn.execute(
        `INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, 'rider')`,
        [userId, email, passwordHash, `Eval Rider ${i + 1}`]
      );
      await conn.execute(
        `INSERT INTO riders (id, user_id, capacity, active_orders_count, is_online) VALUES (?, ?, ?, 0, 0)`,
        [riderId, userId, riderCapacity]
      );
      const token = signToken({ sub: userId, role: 'rider', email, riderId });
      riders.push({ id: riderId, token, capacity: riderCapacity });
    }

    const restaurants = [];
    for (let i = 0; i < restaurantCount; i += 1) {
      const userId = crypto.randomUUID();
      const restaurantId = crypto.randomUUID();
      const email = `eval-restaurant-${batchTag}-${i}@tomato.test`;
      await conn.execute(
        `INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, 'restaurant')`,
        [userId, email, passwordHash, `Eval Restaurant ${i + 1}`]
      );
      await conn.execute(
        `INSERT INTO restaurants (id, owner_id, name, lat, lng) VALUES (?, ?, ?, ?, ?)`,
        [restaurantId, userId, `Eval Kitchen ${i + 1}`, jitter(near.lat, 0.002), jitter(near.lng, 0.002)]
      );
      const token = signToken({ sub: userId, role: 'restaurant', email, restaurantId });
      restaurants.push({ id: restaurantId, token });
    }

    const customers = [];
    for (let i = 0; i < customerCount; i += 1) {
      const userId = crypto.randomUUID();
      const email = `eval-customer-${batchTag}-${i}@tomato.test`;
      await conn.execute(
        `INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, 'customer')`,
        [userId, email, passwordHash, `Eval Customer ${i + 1}`]
      );
      const token = signToken({ sub: userId, role: 'customer', email });
      customers.push({ id: userId, token });
    }

    return { riders, restaurants, customers };
  });
}

module.exports = { createEvalActors };
