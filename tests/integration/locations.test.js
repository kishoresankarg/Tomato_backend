const request = require('supertest');
const { createApp } = require('../../src/app');
const {
  updateRiderLocation,
  findNearbyOnlineRiders,
  getRiderLocation,
  sweepOfflineRiders,
} = require('../../src/services/locationService');
const { setupSuite, teardownSuite, resetDatabase, resetRedis, seedActors } = require('../helpers');

describe('Redis GEO rider locations and 60s offline detection', () => {
  let app;

  beforeAll(async () => {
    await setupSuite();
    app = createApp();
  });

  beforeEach(async () => {
    await resetDatabase();
    await resetRedis();
  });

  afterAll(async () => {
    await teardownSuite();
  });

  test('orders nearby riders by distance and excludes riders silent > 60 seconds', async () => {
    const { riders } = await seedActors(app, { riders: 3, restaurants: 1, customers: 1 });
    const [nearRider, farRider, staleRider] = riders;

    // Live ping via HTTP for nearRider and farRider
    const nearRes = await request(app)
      .post(`/api/riders/${nearRider.id}/location`)
      .set('Authorization', `Bearer ${nearRider.token}`)
      .send({ lat: 12.972, lng: 77.595 });
    expect(nearRes.status).toBe(200);

    const farRes = await request(app)
      .post(`/api/riders/${farRider.id}/location`)
      .set('Authorization', `Bearer ${farRider.token}`)
      .send({ lat: 12.99, lng: 77.61 });
    expect(farRes.status).toBe(200);

    // Simulate rider silent for 75 seconds
    await updateRiderLocation(staleRider.id, {
      lat: 12.9717,
      lng: 77.5947,
      timestampMs: Date.now() - 75_000,
    });

    const nearby = await findNearbyOnlineRiders({
      lat: 12.9716,
      lng: 77.5946,
      radiusKm: 5,
    });

    expect(nearby.map((r) => r.rider_id)).toEqual([nearRider.id, farRider.id]);
    expect(await getRiderLocation(staleRider.id)).toBeNull();

    // Sweep cleans stale entries
    await updateRiderLocation(staleRider.id, {
      lat: 12.9717,
      lng: 77.5947,
      timestampMs: Date.now() - 90_000,
    });
    const swept = await sweepOfflineRiders();
    expect(swept).toBeGreaterThanOrEqual(1);
  });
});
