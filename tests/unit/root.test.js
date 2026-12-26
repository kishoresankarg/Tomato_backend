const request = require('supertest');
const { createApp } = require('../../src/app');

describe('Root endpoint (GET /)', () => {
  test('returns HTTP 200 with safe operational metadata', async () => {
    const app = createApp();
    const res = await request(app).get('/');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      project: 'Tomato Live',
      status: 'running',
      message: 'Tomato Live Backend API is operational',
      health: '/api/health',
    });
  });
});
