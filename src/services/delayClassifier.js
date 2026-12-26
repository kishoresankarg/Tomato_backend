const config = require('../config/env');

const THRESHOLDS_MINUTES = {
  PLACED_WAIT: 5,
  PREP_WAIT: 20,
  DISPATCH_WAIT: 3,
  PICKUP_WAIT: 10,
  TRANSIT_WAIT: 30,
};

function minutesSince(dateValue, nowMs) {
  if (!dateValue) return 0;
  const ts = dateValue instanceof Date ? dateValue.getTime() : new Date(dateValue).getTime();
  return Math.max(0, Math.round(((nowMs - ts) / 60000) * 10) / 10);
}

/**
 * Deterministic delay reason classifier for operations and AI support grounding.
 */
function classifyOrderDelay({ order, offers = [], riderLocation = null, eta = null, now = new Date() }) {
  const nowMs = now.getTime();
  const ageMinutes = minutesSince(order.created_at, nowMs);

  if (order.status === 'DELIVERED') {
    return {
      is_delayed: false,
      delay_minutes: 0,
      reason_code: 'DELIVERED',
      explanation: 'Order has already been delivered.',
      recommended_action: 'No action needed.',
    };
  }

  if (order.status === 'CANCELLED') {
    return {
      is_delayed: false,
      delay_minutes: 0,
      reason_code: 'CANCELLED',
      explanation: order.cancellation_reason || 'Order was cancelled.',
      recommended_action: 'Confirm refund status if payment was completed.',
    };
  }

  if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
    const delayed = ageMinutes >= THRESHOLDS_MINUTES.PLACED_WAIT;
    return {
      is_delayed: delayed,
      delay_minutes: delayed ? Math.round(ageMinutes - THRESHOLDS_MINUTES.PLACED_WAIT) : 0,
      reason_code: 'PAYMENT_PENDING',
      explanation: 'Order cannot be accepted by the restaurant until payment succeeds.',
      recommended_action: 'Check payment webhook delivery or ask customer to retry payment.',
    };
  }

  if (order.status === 'ACCEPTED') {
    const prepMinutes = minutesSince(order.accepted_at || order.created_at, nowMs);
    if (prepMinutes > THRESHOLDS_MINUTES.PREP_WAIT) {
      return {
        is_delayed: true,
        delay_minutes: Math.round(prepMinutes - THRESHOLDS_MINUTES.PREP_WAIT),
        reason_code: 'RESTAURANT_PREP_DELAY',
        explanation: `Restaurant has been preparing the order for ${prepMinutes} minutes (threshold ${THRESHOLDS_MINUTES.PREP_WAIT}m).`,
        recommended_action: 'Contact restaurant kitchen to confirm estimated ready time.',
      };
    }
    return {
      is_delayed: false,
      delay_minutes: 0,
      reason_code: 'ON_TRACK',
      explanation: `Order is being prepared by the restaurant (${prepMinutes} minutes elapsed).`,
      recommended_action: 'Monitor kitchen prep SLA.',
    };
  }

  if (order.status === 'READY' && !order.rider_id) {
    const readyWait = minutesSince(order.ready_at || order.updated_at, nowMs);
    const expiredCount = offers.filter((o) => o.status === 'EXPIRED').length;
    const rejectedCount = offers.filter((o) => o.status === 'REJECTED').length;

    if (order.dispatch_status === 'EXHAUSTED' || offers.length === 0) {
      if (readyWait >= THRESHOLDS_MINUTES.DISPATCH_WAIT || order.dispatch_status === 'EXHAUSTED') {
        return {
          is_delayed: true,
          delay_minutes: Math.max(1, Math.round(readyWait)),
          reason_code: 'NO_RIDER_AVAILABLE',
          explanation: `No online rider with spare capacity was available within ${config.DISPATCH_MAX_RADIUS_KM} km.`,
          recommended_action: 'Expand dispatch radius or alert fleet ops to incentivize nearby riders.',
        };
      }
    }

    if (expiredCount > 0 || rejectedCount > 0) {
      return {
        is_delayed: readyWait >= THRESHOLDS_MINUTES.DISPATCH_WAIT,
        delay_minutes: readyWait >= THRESHOLDS_MINUTES.DISPATCH_WAIT ? Math.round(readyWait) : 0,
        reason_code: 'OFFER_TIMEOUT_RETRY',
        explanation: `Dispatch is retrying after ${expiredCount} expired and ${rejectedCount} rejected offer(s).`,
        recommended_action: 'Monitor active dispatch offer queue.',
      };
    }

    return {
      is_delayed: readyWait >= THRESHOLDS_MINUTES.DISPATCH_WAIT,
      delay_minutes: readyWait >= THRESHOLDS_MINUTES.DISPATCH_WAIT ? Math.round(readyWait) : 0,
      reason_code: readyWait >= THRESHOLDS_MINUTES.DISPATCH_WAIT ? 'DISPATCH_SEARCHING' : 'ON_TRACK',
      explanation: `Order is ready and dispatch is assigning the nearest available rider (${readyWait}m waiting).`,
      recommended_action: 'Wait for current offer response.',
    };
  }

  if (order.status === 'READY' && order.rider_id) {
    const pickupWait = minutesSince(order.assigned_at || order.ready_at, nowMs);
    if (!riderLocation) {
      return {
        is_delayed: true,
        delay_minutes: Math.max(1, Math.round(pickupWait)),
        reason_code: 'RIDER_OFFLINE',
        explanation: `Assigned rider has not sent a GPS ping within the last ${config.RIDER_OFFLINE_SECONDS} seconds.`,
        recommended_action: 'Contact rider or reassign the order.',
      };
    }
    if (pickupWait > THRESHOLDS_MINUTES.PICKUP_WAIT) {
      return {
        is_delayed: true,
        delay_minutes: Math.round(pickupWait - THRESHOLDS_MINUTES.PICKUP_WAIT),
        reason_code: 'PICKUP_DELAY',
        explanation: `Rider was assigned ${pickupWait} minutes ago and has not picked up the order yet.`,
        recommended_action: 'Check rider distance to restaurant and handoff status.',
      };
    }
    return {
      is_delayed: false,
      delay_minutes: 0,
      reason_code: 'ON_TRACK',
      explanation: 'Rider is assigned and heading to the restaurant for pickup.',
      recommended_action: 'Continue live tracking.',
    };
  }

  if (order.status === 'PICKED_UP') {
    const transitMinutes = minutesSince(order.picked_up_at || order.updated_at, nowMs);
    if (!riderLocation) {
      return {
        is_delayed: true,
        delay_minutes: Math.max(1, Math.round(transitMinutes)),
        reason_code: 'RIDER_OFFLINE',
        explanation: `Rider GPS signal has been silent for over ${config.RIDER_OFFLINE_SECONDS} seconds while in transit.`,
        recommended_action: 'Contact rider immediately to verify delivery progress.',
      };
    }
    if (transitMinutes > THRESHOLDS_MINUTES.TRANSIT_WAIT || (eta && eta.eta_minutes > THRESHOLDS_MINUTES.TRANSIT_WAIT)) {
      return {
        is_delayed: true,
        delay_minutes: Math.round(Math.max(transitMinutes, eta?.eta_minutes || 0) - THRESHOLDS_MINUTES.TRANSIT_WAIT),
        reason_code: 'TRANSIT_DELAY',
        explanation: `Order has been in transit for ${transitMinutes} minutes (estimated remaining: ${eta?.eta_minutes ?? 'unknown'}m).`,
        recommended_action: 'Check traffic conditions and update customer ETA.',
      };
    }
    return {
      is_delayed: false,
      delay_minutes: 0,
      reason_code: 'ON_TRACK',
      explanation: `Rider is en route to dropoff (${eta?.eta_minutes ?? 'calculating'}m ETA).`,
      recommended_action: 'Continue live tracking.',
    };
  }

  return {
    is_delayed: false,
    delay_minutes: 0,
    reason_code: 'ON_TRACK',
    explanation: `Order is currently in ${order.status} status.`,
    recommended_action: 'No action needed.',
  };
}

module.exports = { classifyOrderDelay };
