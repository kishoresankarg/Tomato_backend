const jwt = require('jsonwebtoken');
const config = require('../config/env');

const JWT_ISSUER = 'tomato-live';
const JWT_AUDIENCE = 'tomato-live-api';
const JWT_ALGORITHM = 'HS256';

function signToken(payload, options = {}) {
  return jwt.sign(payload, config.JWT_SECRET, {
    algorithm: JWT_ALGORITHM,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    expiresIn: options.expiresIn || config.JWT_EXPIRES_IN,
  });
}

function verifyToken(token) {
  return jwt.verify(token, config.JWT_SECRET, {
    algorithms: [JWT_ALGORITHM],
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  });
}

module.exports = {
  signToken,
  verifyToken,
  JWT_ISSUER,
  JWT_AUDIENCE,
  JWT_ALGORITHM,
};
