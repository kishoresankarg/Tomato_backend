const { canTransition, getAllowedRoles, isTerminal } = require('../../src/utils/stateMachine');

describe('Order state machine', () => {
  test('allows legal forward lifecycle transitions', () => {
    expect(canTransition('PLACED', 'ACCEPTED')).toBe(true);
    expect(canTransition('ACCEPTED', 'READY')).toBe(true);
    expect(canTransition('READY', 'PICKED_UP')).toBe(true);
    expect(canTransition('PICKED_UP', 'DELIVERED')).toBe(true);
  });

  test('rejects skipping or reversing states', () => {
    expect(canTransition('PLACED', 'READY')).toBe(false);
    expect(canTransition('PLACED', 'DELIVERED')).toBe(false);
    expect(canTransition('ACCEPTED', 'PICKED_UP')).toBe(false);
    expect(canTransition('READY', 'ACCEPTED')).toBe(false);
    expect(canTransition('DELIVERED', 'CANCELLED')).toBe(false);
    expect(canTransition('CANCELLED', 'ACCEPTED')).toBe(false);
  });

  test('enforces role permissions for cancellation and delivery', () => {
    expect(getAllowedRoles('PLACED', 'CANCELLED')).toContain('customer');
    expect(getAllowedRoles('READY', 'CANCELLED')).not.toContain('customer');
    expect(getAllowedRoles('READY', 'CANCELLED')).toContain('restaurant');
    expect(getAllowedRoles('PICKED_UP', 'CANCELLED')).toEqual(['admin']);
    expect(getAllowedRoles('PICKED_UP', 'DELIVERED')).toEqual(['rider', 'admin']);
  });

  test('marks DELIVERED and CANCELLED as terminal', () => {
    expect(isTerminal('DELIVERED')).toBe(true);
    expect(isTerminal('CANCELLED')).toBe(true);
    expect(isTerminal('READY')).toBe(false);
  });
});
