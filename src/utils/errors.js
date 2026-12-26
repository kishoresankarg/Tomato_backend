class AppError extends Error {
  constructor(statusCode, code, message, details = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Error.captureStackTrace(this, this.constructor);
  }
}

function formatErrorResponse(code, message, details = null) {
  const payload = {
    error: {
      code,
      message,
    },
  };
  if (details !== null && details !== undefined) {
    payload.error.details = details;
  }
  return payload;
}

module.exports = { AppError, formatErrorResponse };
