/**
 * Captures the exact raw request body Buffer before Express parses JSON.
 * Required for HMAC-SHA256 verification on payment webhooks.
 */
function captureRawBody(req, _res, buf) {
  if (buf && buf.length > 0) {
    req.rawBody = Buffer.from(buf);
  } else {
    req.rawBody = Buffer.alloc(0);
  }
}

module.exports = { captureRawBody };
