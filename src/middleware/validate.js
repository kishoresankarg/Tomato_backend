const { ZodError } = require('zod');
const { AppError } = require('../utils/errors');

function validate(schemas = {}) {
  return (req, _res, next) => {
    try {
      if (schemas.params) {
        req.params = schemas.params.parse(req.params);
      }
      if (schemas.query) {
        req.query = schemas.query.parse(req.query);
      }
      if (schemas.body) {
        req.body = schemas.body.parse(req.body);
      }
      return next();
    } catch (err) {
      if (err instanceof ZodError) {
        return next(
          new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', {
            issues: err.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: issue.message,
              code: issue.code,
            })),
          })
        );
      }
      return next(err);
    }
  };
}

module.exports = { validate };
