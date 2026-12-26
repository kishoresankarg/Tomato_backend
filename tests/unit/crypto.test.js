const {
  signWebhookPayload,
  verifyWebhookSignature,
  stableRequestHash,
} = require('../../src/utils/crypto');

describe('Crypto & webhook signature helpers', () => {
  const secret = 'whsec_aiopen_r2_test';
  const rawBody = Buffer.from('{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"abc","amount":20}}');

  test('verifies valid signature within replay window', () => {
    const ts = 1700000000;
    const sig = signWebhookPayload(secret, ts, rawBody);
    const result = verifyWebhookSignature({
      headerValue: `t=${ts},v1=${sig}`,
      rawBody,
      secret,
      toleranceSeconds: 300,
      nowSeconds: ts + 120,
    });
    expect(result.valid).toBe(true);
  });

  test('rejects tampered raw body', () => {
    const ts = 1700000000;
    const sig = signWebhookPayload(secret, ts, rawBody);
    const tampered = Buffer.from(rawBody.toString().replace('20', '99'));
    const result = verifyWebhookSignature({
      headerValue: `t=${ts},v1=${sig}`,
      rawBody: tampered,
      secret,
      toleranceSeconds: 300,
      nowSeconds: ts,
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('INVALID_SIGNATURE');
  });

  test('rejects replayed timestamp outside tolerance window', () => {
    const ts = 1700000000;
    const sig = signWebhookPayload(secret, ts, rawBody);
    const result = verifyWebhookSignature({
      headerValue: `t=${ts},v1=${sig}`,
      rawBody,
      secret,
      toleranceSeconds: 300,
      nowSeconds: ts + 301,
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('TIMESTAMP_OUT_OF_TOLERANCE');
  });

  test('stableRequestHash ignores object key ordering', () => {
    const h1 = stableRequestHash({ b: 2, a: 1, nested: { y: true, x: false } });
    const h2 = stableRequestHash({ nested: { x: false, y: true }, a: 1, b: 2 });
    expect(h1).toBe(h2);
  });
});
