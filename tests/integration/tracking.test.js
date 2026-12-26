const http = require('http');
const request = require('supertest');
const { createApp } = require('../../src/app');
const { query } = require('../../src/config/db');
const {
  setupSuite,
  teardownSuite,
  resetDatabase,
  resetRedis,
  seedActors,
  createAndPayOrder,
} = require('../helpers');

function readSseEvents(url, token, { maxEvents = 2, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.get(
      `${url}?token=${encodeURIComponent(token)}`,
      { headers: { Accept: 'text/event-stream' } },
      (res) => {
        if (res.statusCode !== 200) {
          return reject(new Error(`Expected SSE 200, got ${res.statusCode}`));
        }
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() || '';
          for (const block of blocks) {
            if (!block.trim() || block.startsWith(':')) continue;
            const lines = block.split('\n');
            let eventName = 'message';
            let dataStr = '';
            for (const line of lines) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              if (line.startsWith('data:')) dataStr += line.slice(5).trim();
            }
            if (dataStr) {
              events.push({ event: eventName, data: JSON.parse(dataStr) });
              if (events.length >= maxEvents) {
                clearTimeout(timer);
                req.destroy();
                resolve(events);
                return;
              }
            }
          }
        });
      }
    );
    req.on('error', (err) => {
      if (events.length >= maxEvents) return;
      reject(err);
    });
    const timer = setTimeout(() => {
      req.destroy();
      resolve(events);
    }, timeoutMs);
  });
}

describe('Realtime SSE tracking and ETA updates', () => {
  let app;
  let server;
  let port;

  beforeAll(async () => {
    await setupSuite();
    app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    port = server.address().port;
  });

  beforeEach(async () => {
    await resetDatabase();
    await resetRedis();
  });

  afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await teardownSuite();
  });

  test('streams initial snapshot and live rider location with ETA updates', async () => {
    const { riders, restaurants, customers } = await seedActors(app, {
      riders: 1,
      restaurants: 1,
      customers: 1,
    });
    const rider = riders[0];
    const customer = customers[0];
    const order = await createAndPayOrder(app, {
      customer,
      restaurant: restaurants[0],
      key: 'sse-order-1',
      dropoff: { lat: 13.0, lng: 77.62 },
    });

    await query(
      `UPDATE orders SET status = 'PICKED_UP', rider_id = ?, dispatch_status = 'ASSIGNED', picked_up_at = UTC_TIMESTAMP(3) WHERE id = ?`,
      [rider.id, order.id]
    );

    const streamPromise = readSseEvents(`http://127.0.0.1:${port}/api/orders/${order.id}/track`, customer.token, {
      maxEvents: 2,
      timeoutMs: 4000,
    });

    // Give SSE client a moment to subscribe to Redis Pub/Sub
    await new Promise((r) => setTimeout(r, 200));

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 12.985, lng: 77.605 });

    const events = await streamPromise;
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events[0].event).toBe('snapshot');
    expect(events[0].data.order_id).toBe(order.id);
    expect(events[1].event).toBe('rider.location');
    expect(events[1].data.eta).toBeTruthy();
    expect(events[1].data.eta.eta_minutes).toBeGreaterThan(0);
    expect(events[1].data.rider_location.lat).toBe(12.985);
  });
});
