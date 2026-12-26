const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { query, withTransaction } = require('../config/db');
const { signToken } = require('../utils/jwt');
const { AppError } = require('../utils/errors');

function buildAuthResponse(user, extras = {}) {
  const token = signToken({
    sub: user.id,
    role: user.role,
    email: user.email,
    riderId: extras.riderId || null,
    restaurantId: extras.restaurantId || null,
  });

  return {
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      ...(extras.riderId ? { rider_id: extras.riderId, capacity: extras.capacity } : {}),
      ...(extras.restaurantId ? { restaurant_id: extras.restaurantId } : {}),
    },
  };
}

async function register({ email, password, name, role, restaurant, rider_capacity }) {
  const normalizedEmail = email.trim().toLowerCase();
  const passwordHash = await bcrypt.hash(password, 10);
  const userId = crypto.randomUUID();

  try {
    return await withTransaction(async (conn) => {
      await conn.execute(
        `INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, ?)`,
        [userId, normalizedEmail, passwordHash, name.trim(), role]
      );

      let riderId = null;
      let capacity = null;
      let restaurantId = null;

      if (role === 'rider') {
        riderId = crypto.randomUUID();
        capacity = rider_capacity || 2;
        await conn.execute(
          `INSERT INTO riders (id, user_id, capacity, active_orders_count, is_online) VALUES (?, ?, ?, 0, 0)`,
          [riderId, userId, capacity]
        );
      } else if (role === 'restaurant') {
        restaurantId = crypto.randomUUID();
        const restName = restaurant?.name || `${name.trim()} Kitchen`;
        const restLat = restaurant?.lat ?? 12.9716;
        const restLng = restaurant?.lng ?? 77.5946;
        await conn.execute(
          `INSERT INTO restaurants (id, owner_id, name, lat, lng) VALUES (?, ?, ?, ?, ?)`,
          [restaurantId, userId, restName, restLat, restLng]
        );
      }

      return buildAuthResponse(
        { id: userId, email: normalizedEmail, name: name.trim(), role },
        { riderId, capacity, restaurantId }
      );
    });
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
    }
    throw err;
  }
}

async function login({ email, password }) {
  const normalizedEmail = email.trim().toLowerCase();
  const users = await query(
    `SELECT id, email, password_hash, name, role FROM users WHERE email = ? LIMIT 1`,
    [normalizedEmail]
  );

  if (users.length === 0) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const user = users[0];
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  let riderId = null;
  let capacity = null;
  let restaurantId = null;

  if (user.role === 'rider') {
    const riders = await query(`SELECT id, capacity FROM riders WHERE user_id = ? LIMIT 1`, [user.id]);
    if (riders.length > 0) {
      riderId = riders[0].id;
      capacity = riders[0].capacity;
    }
  } else if (user.role === 'restaurant') {
    const restaurants = await query(
      `SELECT id FROM restaurants WHERE owner_id = ? ORDER BY created_at ASC LIMIT 1`,
      [user.id]
    );
    if (restaurants.length > 0) {
      restaurantId = restaurants[0].id;
    }
  }

  return buildAuthResponse(user, { riderId, capacity, restaurantId });
}

module.exports = { register, login, buildAuthResponse };
