const ORDER_STATUS = Object.freeze({
  PLACED: 'PLACED',
  ACCEPTED: 'ACCEPTED',
  READY: 'READY',
  PICKED_UP: 'PICKED_UP',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
});

const TERMINAL_STATUSES = new Set([ORDER_STATUS.DELIVERED, ORDER_STATUS.CANCELLED]);

const ALLOWED_TRANSITIONS = Object.freeze({
  PLACED: [ORDER_STATUS.ACCEPTED, ORDER_STATUS.CANCELLED],
  ACCEPTED: [ORDER_STATUS.READY, ORDER_STATUS.CANCELLED],
  READY: [ORDER_STATUS.PICKED_UP, ORDER_STATUS.CANCELLED],
  PICKED_UP: [ORDER_STATUS.DELIVERED, ORDER_STATUS.CANCELLED],
  DELIVERED: [],
  CANCELLED: [],
});

const TRANSITION_ROLES = Object.freeze({
  'PLACED->ACCEPTED': ['restaurant', 'admin'],
  'ACCEPTED->READY': ['restaurant', 'admin'],
  'READY->PICKED_UP': ['rider', 'admin'],
  'PICKED_UP->DELIVERED': ['rider', 'admin'],
  'PLACED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'ACCEPTED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'READY->CANCELLED': ['restaurant', 'admin'],
  'PICKED_UP->CANCELLED': ['admin'],
});

function canTransition(fromStatus, toStatus) {
  const nextStates = ALLOWED_TRANSITIONS[fromStatus] || [];
  return nextStates.includes(toStatus);
}

function getAllowedRoles(fromStatus, toStatus) {
  return TRANSITION_ROLES[`${fromStatus}->${toStatus}`] || [];
}

function isTerminal(status) {
  return TERMINAL_STATUSES.has(status);
}

module.exports = {
  ORDER_STATUS,
  ALLOWED_TRANSITIONS,
  canTransition,
  getAllowedRoles,
  isTerminal,
};
