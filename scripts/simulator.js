/**
 * G2 Simulator: creates N moving riders (default 100) and M orders (default 200),
 * signs payments, marks orders READY, accepts offers, moves riders, and completes deliveries.
 *
 * Usage:
 *   node scripts/simulator.js
 *   BASE_URL=http://localhost:3000 RIDERS=100 ORDERS=200 node scripts/simulator.js
 */
const crypto = require('crypto');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const RIDER_COUNT = Number(process.env.RIDERS || 100);
const ORDER_COUNT = Number(process.env.ORDERS || 200);
const RESTAURANT_COUNT = Number(process.env.RESTAURANTS || 10);
const CUSTOMER_COUNT = Number(process.env.CUSTOMERS || 50);
const RIDER_CAPACITY = Number(process.env.RIDER_CAPACITY || 2);
const CENTER = { lat: 12.9716, lng: 77.5946 };

function signWebhook(timestamp, rawBody) {
  return crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
}

async function api(path, { method = 'GET', token = null, body = null, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;

  let payload;
  if (body !== null) {
    reqHeaders['Content-Type'] = 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: reqHeaders,
    body: payload,
  });

  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, data: json };
}

function jitter(base, radius = 0.02) {
  return Number((base + (Math.random() * 2 - 1) * radius).toFixed(6));
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (idx < items.length) {
      const current = idx;
      idx += 1;
      await fn(items[current], current);
    }
  });
  await Promise.all(workers);
}

async function main() {
  const startMs = Date.now();
  console.log(`Starting Tomato Live simulator: ${RIDER_COUNT} riders, ${ORDER_COUNT} orders -> ${BASE_URL}`);

  const actorsRes = await api('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: RIDER_COUNT,
      restaurants: RESTAURANT_COUNT,
      customers: CUSTOMER_COUNT,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (actorsRes.status !== 201) {
    throw new Error(`Failed to seed actors: ${actorsRes.status} ${JSON.stringify(actorsRes.data)}`);
  }

  const { riders, restaurants, customers } = actorsRes.data;
  const riderCoords = new Map(
    riders.map((r) => [r.id, { lat: jitter(CENTER.lat, 0.015), lng: jitter(CENTER.lng, 0.015) }])
  );

  // Initial rider pings
  await runPool(riders, 25, async (rider) => {
    const pos = riderCoords.get(rider.id);
    await api(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: pos,
    });
  });

  // Periodically move riders every 5 seconds
  let running = true;
  const moveTimer = setInterval(async () => {
    if (!running) return;
    await runPool(riders, 25, async (rider) => {
      const pos = riderCoords.get(rider.id);
      pos.lat = Number((pos.lat + (Math.random() - 0.5) * 0.001).toFixed(6));
      pos.lng = Number((pos.lng + (Math.random() - 0.5) * 0.001).toFixed(6));
      await api(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        token: rider.token,
        body: pos,
      }).catch(() => {});
    });
  }, 5000);

  // Track metrics
  const orders = [];
  const readyAtByOrder = new Map();
  const assignedByOrder = new Map();
  const activeCountByRider = new Map();
  const assignLatenciesMs = [];
  const offerLatenciesMs = [];
  let maxObservedCapacity = 0;
  let doubleAssignments = 0;
  let deliveredCount = 0;
  let acceptConflicts = 0;
  let rateLimitedCount = 0;
  let batchOffersAccepted = 0;
  let surgeOffersAccepted = 0;
  let orderCreationDone = false;

  const deadlineMs = Number(process.env.SIM_TIMEOUT_MS || 110_000);
  const deadline = Date.now() + deadlineMs;

  // Start rider offer-polling loop CONCURRENTLY with order creation (realistic live traffic)
  const riderLoopPromise = (async () => {
    while ((!orderCreationDone || deliveredCount < orders.length) && Date.now() < deadline) {
      await runPool(riders, 25, async (rider) => {
        const offersRes = await api(`/api/riders/${rider.id}/offers`, {
          token: rider.token,
        });
        if (offersRes.status === 429) {
          rateLimitedCount += 1;
          return;
        }
        if (offersRes.status !== 200 || !offersRes.data.offers) return;

        for (const offer of offersRes.data.offers) {
          const readyAt = readyAtByOrder.get(offer.order_id);
          if (readyAt && offer.offered_at) {
            const oLat = new Date(offer.offered_at).getTime() - readyAt;
            if (oLat >= 0) offerLatenciesMs.push(oLat);
          }

          const acceptRes = await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            token: rider.token,
          });
          if (acceptRes.status === 429) {
            rateLimitedCount += 1;
          } else if (acceptRes.status === 200) {
            if (acceptRes.data.offer_type === 'BATCH') batchOffersAccepted += 1;
            if (Number(acceptRes.data.surge_multiplier) > 1) surgeOffersAccepted += 1;

            const prev = assignedByOrder.get(offer.order_id);
            if (prev && prev !== rider.id) {
              doubleAssignments += 1;
            }
            if (!prev && readyAt) {
              assignLatenciesMs.push(Date.now() - readyAt);
            }
            assignedByOrder.set(offer.order_id, rider.id);
            const count = (activeCountByRider.get(rider.id) || 0) + 1;
            activeCountByRider.set(rider.id, count);
            if (count > maxObservedCapacity) maxObservedCapacity = count;

            // Complete delivery so rider frees capacity for remaining orders
            await api(`/api/orders/${offer.order_id}/status`, {
              method: 'POST',
              token: rider.token,
              body: { status: 'PICKED_UP' },
            });
            const delRes = await api(`/api/orders/${offer.order_id}/status`, {
              method: 'POST',
              token: rider.token,
              body: { status: 'DELIVERED' },
            });
            if (delRes.status === 200) {
              activeCountByRider.set(rider.id, Math.max(0, (activeCountByRider.get(rider.id) || 1) - 1));
              deliveredCount += 1;
            }
          } else if (acceptRes.status === 409 || acceptRes.status === 410) {
            acceptConflicts += 1;
          }
        }
      });
      await new Promise((r) => setTimeout(r, 500));
    }
  })();

  // Create orders, pay via signed webhook, mark READY
  await runPool(Array.from({ length: ORDER_COUNT }, (_, i) => i), 20, async (i) => {
    const customer = customers[i % customers.length];
    const restaurant = restaurants[i % restaurants.length];
    const createRes = await api('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': `sim-${Date.now()}-${i}` },
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Simulator Meal', quantity: 1, price: 15.0 }],
        dropoff: { lat: jitter(CENTER.lat, 0.02), lng: jitter(CENTER.lng, 0.02) },
      },
    });
    if (createRes.status === 429) {
      rateLimitedCount += 1;
      return;
    }
    if (createRes.status !== 201) return;
    const order = createRes.data;

    const eventBody = JSON.stringify({
      id: `evt_sim_${order.id}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = signWebhook(ts, eventBody);
    await api('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': `t=${ts},v1=${sig}` },
      body: eventBody,
    });

    const readyAt = Date.now();
    const readyRes = await api(`/api/orders/${order.id}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
    if (readyRes.status === 200) {
      readyAtByOrder.set(order.id, readyAt);
      orders.push({ id: order.id, customer, restaurant });
    }
  });

  orderCreationDone = true;
  console.log(`Created, paid, and marked READY: ${orders.length}/${ORDER_COUNT} orders`);

  await riderLoopPromise;

  running = false;
  clearInterval(moveTimer);

  assignLatenciesMs.sort((a, b) => a - b);
  offerLatenciesMs.sort((a, b) => a - b);
  const pct = (arr, p) =>
    arr.length === 0 ? null : arr[Math.min(arr.length - 1, Math.floor(arr.length * p))];

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);
  console.log('--- Simulation Summary ---');
  console.log({
    elapsed_seconds: Number(elapsedSec),
    orders_ready: orders.length,
    orders_assigned: assignedByOrder.size,
    orders_delivered: deliveredCount,
    double_assignments: doubleAssignments,
    accept_conflicts_rejected: acceptConflicts,
    rate_limited_429: rateLimitedCount,
    batch_offers_accepted: batchOffersAccepted,
    surge_offers_accepted: surgeOffersAccepted,
    max_observed_rider_load: maxObservedCapacity,
    rider_capacity_limit: RIDER_CAPACITY,
    offer_latency_p50_ms: pct(offerLatenciesMs, 0.5),
    offer_latency_p95_ms: pct(offerLatenciesMs, 0.95),
    assign_latency_p50_ms: pct(assignLatenciesMs, 0.5),
    assign_latency_p95_ms: pct(assignLatenciesMs, 0.95),
    assign_latency_max_ms: pct(assignLatenciesMs, 1),
    throughput_orders_per_sec: Number((deliveredCount / Math.max(Number(elapsedSec), 0.1)).toFixed(2)),
  });

  if (doubleAssignments > 0 || maxObservedCapacity > RIDER_CAPACITY) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
