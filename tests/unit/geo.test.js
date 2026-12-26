const { haversineKm, calculateOrderEta } = require('../../src/utils/geo');

describe('Geo and ETA utilities', () => {
  test('computes realistic distance between two Bengaluru coordinates', () => {
    const dist = haversineKm(12.9716, 77.5946, 12.9816, 77.6046);
    expect(dist).toBeGreaterThan(1.4);
    expect(dist).toBeLessThan(1.7);
  });

  test('ETA decreases as rider approaches dropoff', () => {
    const farEta = calculateOrderEta({
      orderStatus: 'PICKED_UP',
      pickupLat: 12.9716,
      pickupLng: 77.5946,
      dropoffLat: 13.0216,
      dropoffLng: 77.6446,
      riderLocation: { lat: 12.9716, lng: 77.5946 },
    });
    const closeEta = calculateOrderEta({
      orderStatus: 'PICKED_UP',
      pickupLat: 12.9716,
      pickupLng: 77.5946,
      dropoffLat: 13.0216,
      dropoffLng: 77.6446,
      riderLocation: { lat: 13.018, lng: 77.641 },
    });
    expect(closeEta.eta_minutes).toBeLessThan(farEta.eta_minutes);
    expect(closeEta.distance_km).toBeLessThan(farEta.distance_km);
  });

  test('DELIVERED returns zero ETA and CANCELLED returns null', () => {
    expect(
      calculateOrderEta({
        orderStatus: 'DELIVERED',
        pickupLat: 12.97,
        pickupLng: 77.59,
        dropoffLat: 12.98,
        dropoffLng: 77.6,
      }).eta_minutes
    ).toBe(0);

    expect(
      calculateOrderEta({
        orderStatus: 'CANCELLED',
        pickupLat: 12.97,
        pickupLng: 77.59,
        dropoffLat: 12.98,
        dropoffLng: 77.6,
      })
    ).toBeNull();
  });
});
