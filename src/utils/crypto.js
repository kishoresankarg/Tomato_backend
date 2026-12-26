const crypto = require('crypto');

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * Computes HMAC-SHA256 hex digest matching payment webhook contract:
 * HMAC-SHA256(secret, "<t>.<raw body>")
 */
function signWebhookPayload(secret, timestamp, rawBody) {
  const bodyBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  const prefix = Buffer.from(`${timestamp}.`, 'utf8');
  const payload = Buffer.concat([prefix, bodyBuffer]);
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

/**
 * Parses X-Signature header of shape: t=<unix seconds>,v1=<hex>
 */
function parseSignatureHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') {
    return null;
  }

  const parts = headerValue.split(',').map((p) => p.trim());
  let timestamp = null;
  const signatures = [];

  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't') {
      if (!/^\d+$/.test(value)) return null;
      timestamp = Number(value);
    } else if (key === 'v1' && value) {
      signatures.push(value.toLowerCase());
    }
  }

  if (timestamp === null || signatures.length === 0) {
    return null;
  }

  return { timestamp, signatures };
}

function timingSafeHexEqual(aHex, bHex) {
  if (typeof aHex !== 'string' || typeof bHex !== 'string') return false;
  if (!/^[0-9a-f]+$/i.test(aHex) || !/^[0-9a-f]+$/i.test(bHex)) return false;
  if (aHex.length !== bHex.length) return false;
  const bufA = Buffer.from(aHex, 'hex');
  const bufB = Buffer.from(bHex, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies X-Signature header against raw request body and replay tolerance window.
 */
function verifyWebhookSignature({ headerValue, rawBody, secret, toleranceSeconds = 300, nowSeconds }) {
  const parsed = parseSignatureHeader(headerValue);
  if (!parsed) {
    return { valid: false, reason: 'MALFORMED_SIGNATURE_HEADER' };
  }

  const currentSeconds = nowSeconds !== undefined ? nowSeconds : Math.floor(Date.now() / 1000);
  if (Math.abs(currentSeconds - parsed.timestamp) > toleranceSeconds) {
    return { valid: false, reason: 'TIMESTAMP_OUT_OF_TOLERANCE' };
  }

  const expected = signWebhookPayload(secret, parsed.timestamp, rawBody);
  const matched = parsed.signatures.some((sig) => timingSafeHexEqual(expected, sig));

  if (!matched) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  return { valid: true, timestamp: parsed.timestamp };
}

/**
 * Produces canonical JSON hash for idempotency request payload comparison.
 */
function stableRequestHash(obj) {
  function sortValue(val) {
    if (Array.isArray(val)) return val.map(sortValue);
    if (val && typeof val === 'object') {
      return Object.keys(val)
        .sort()
        .reduce((acc, key) => {
          acc[key] = sortValue(val[key]);
          return acc;
        }, {});
    }
    return val;
  }
  return sha256Hex(JSON.stringify(sortValue(obj)));
}

module.exports = {
  sha256Hex,
  signWebhookPayload,
  parseSignatureHeader,
  verifyWebhookSignature,
  stableRequestHash,
};
