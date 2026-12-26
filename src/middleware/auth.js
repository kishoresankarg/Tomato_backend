const { verifyToken } = require('../utils/jwt');
const { AppError } = require('../utils/errors');

function extractToken(req, allowQueryToken = false) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (allowQueryToken && req.query && typeof req.query.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return null;
}

function authenticate(options = {}) {
  const { allowQueryToken = false } = options;
  return (req, _res, next) => {
    const token = extractToken(req, allowQueryToken);
    if (!token) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication token is required'));
    }
    try {
      const payload = verifyToken(token);
      req.user = {
        id: payload.sub,
        role: payload.role,
        email: payload.email,
        riderId: payload.riderId || null,
        restaurantId: payload.restaurantId || null,
      };
      return next();
    } catch (err) {
      return next(new AppError(401, 'INVALID_TOKEN', 'Authentication token is invalid or expired'));
    }
  };
}

function authorize(...roles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication is required'));
    }
    if (!roles.includes(req.user.role)) {
      return next(
        new AppError(403, 'FORBIDDEN', `Role '${req.user.role}' is not permitted for this action`, {
          requiredRoles: roles,
        })
      );
    }
    return next();
  };
}

module.exports = { authenticate, authorize };
