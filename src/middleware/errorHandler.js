const { ZodError } = require('zod');
const { AppError, formatErrorResponse } = require('../utils/errors');
const logger = require('../config/logger');

function notFoundHandler(req, res) {
  res
    .status(404)
    .json(formatErrorResponse('NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`));
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  if (res.headersSent) {
    return res.end();
  }

  if (err instanceof AppError) {
    return res
      .status(err.statusCode)
      .json(formatErrorResponse(err.code, err.message, err.details));
  }

  if (err instanceof ZodError) {
    return res.status(400).json(
      formatErrorResponse('VALIDATION_ERROR', 'Request validation failed', {
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      })
    );
  }

  if (err && err.type === 'entity.parse.failed') {
    return res
      .status(400)
      .json(formatErrorResponse('INVALID_JSON', 'Request body contains invalid JSON'));
  }

  if (err && err.code === 'ER_DUP_ENTRY') {
    return res
      .status(409)
      .json(formatErrorResponse('DUPLICATE_RESOURCE', 'A resource with the same unique key already exists'));
  }

  if (err && err.code === 'ER_NO_REFERENCED_ROW_2') {
    return res
      .status(404)
      .json(formatErrorResponse('REFERENCE_NOT_FOUND', 'Referenced entity does not exist'));
  }

  logger.error('Unhandled request error', {
    method: req.method,
    path: req.originalUrl,
    error: err ? err.message : 'Unknown error',
    stack: err ? err.stack : undefined,
  });

  return res
    .status(500)
    .json(formatErrorResponse('INTERNAL_ERROR', 'An unexpected internal error occurred'));
}

module.exports = { notFoundHandler, errorHandler };
