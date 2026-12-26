const config = require('../config/env');
const { query } = require('../config/db');
const { AppError } = require('../utils/errors');
const { getOrderById } = require('./orderService');
const { getRiderLocation } = require('./locationService');
const { calculateOrderEta } = require('../utils/geo');
const { classifyOrderDelay } = require('./delayClassifier');
const logger = require('../config/logger');

const GEMINI_TOOL_DECLARATIONS = [
  {
    name: 'get_order_details',
    description: 'Fetch authoritative order status, payment status, total, rider assignment, and timestamps from MySQL.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: { type: 'STRING', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_tracking',
    description: 'Fetch live rider GPS location, online status, and calculated ETA from Redis.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: { type: 'STRING', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_timeline',
    description: 'Fetch order status history and dispatch offer attempts (accepted, rejected, expired).',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: { type: 'STRING', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'classify_order_delay',
    description: 'Classify whether an order is delayed and determine the operational delay reason code.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_id: { type: 'STRING', description: 'UUID of the order' },
      },
      required: ['order_id'],
    },
  },
];

async function executeSupportTool(name, args, user) {
  const orderId = args?.order_id;
  if (!orderId) {
    return { error: 'order_id is required' };
  }

  try {
    if (name === 'get_order_details') {
      const order = await getOrderById(orderId, user, { includeHistory: false });
      return {
        id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        dispatch_status: order.dispatch_status,
        total: order.total,
        rider_id: order.rider_id,
        created_at: order.created_at,
        accepted_at: order.accepted_at,
        ready_at: order.ready_at,
        assigned_at: order.assigned_at,
        picked_up_at: order.picked_up_at,
        delivered_at: order.delivered_at,
        cancelled_at: order.cancelled_at,
        cancellation_reason: order.cancellation_reason,
      };
    }

    if (name === 'get_order_tracking') {
      const order = await getOrderById(orderId, user, { includeHistory: false });
      const riderLocation = order.rider_id ? await getRiderLocation(order.rider_id) : null;
      const eta = calculateOrderEta({
        orderStatus: order.status,
        pickupLat: order.pickup.lat,
        pickupLng: order.pickup.lng,
        dropoffLat: order.dropoff.lat,
        dropoffLng: order.dropoff.lng,
        riderLocation,
      });
      return {
        order_id: order.id,
        status: order.status,
        rider_id: order.rider_id,
        rider_location: riderLocation,
        eta,
      };
    }

    if (name === 'get_order_timeline') {
      const order = await getOrderById(orderId, user, { includeHistory: true });
      const offers = await query(
        `SELECT id AS offer_id, rider_id, status, distance_km, attempt_number, offered_at, expires_at, responded_at
         FROM dispatch_offers
         WHERE order_id = ?
         ORDER BY offered_at ASC`,
        [orderId]
      );
      return {
        order_id: order.id,
        history: order.history,
        dispatch_offers: offers,
      };
    }

    if (name === 'classify_order_delay') {
      const order = await getOrderById(orderId, user, { includeHistory: false });
      const offers = await query(
        `SELECT status, offered_at, expires_at, responded_at FROM dispatch_offers WHERE order_id = ?`,
        [orderId]
      );
      const riderLocation = order.rider_id ? await getRiderLocation(order.rider_id) : null;
      return classifyOrderDelay({
        order,
        offers,
        riderLocation,
        eta: order.eta,
      });
    }

    return { error: `Unknown tool: ${name}` };
  } catch (err) {
    if (err instanceof AppError) {
      return { error: err.message, code: err.code };
    }
    throw err;
  }
}

async function callGemini({ contents }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    config.GEMINI_MODEL
  )}:generateContent?key=${encodeURIComponent(config.GEMINI_API_KEY)}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: {
        parts: [
          {
            text:
              'You are Tomato Live support assistant. NEVER invent, guess, or assume any order status, rider location, ETA, or delay reason. ' +
              'ALWAYS call the provided tools to read real data before answering. ' +
              'If a tool returns an error or missing order, clearly state that you could not find or access the order. ' +
              'Keep responses concise, factual, and grounded strictly in tool outputs.',
          },
        ],
      },
      tools: [{ functionDeclarations: GEMINI_TOOL_DECLARATIONS }],
      contents,
      generationConfig: {
        temperature: 0.1,
      },
    }),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Gemini API error (${response.status}): ${text}`);
  }

  return response.json();
}

function buildDeterministicAnswer({ question, order, delay, eta }) {
  const lower = question.toLowerCase();
  const statusSentence = `Your order (${order.id}) is currently ${order.status} (payment: ${order.payment_status}).`;

  let detailSentence = '';
  if (lower.includes('late') || lower.includes('delay') || lower.includes('why')) {
    detailSentence = `Delay classification: ${delay.reason_code}. ${delay.explanation}`;
  } else if (order.status === 'DELIVERED') {
    detailSentence = 'It has been delivered.';
  } else if (order.status === 'CANCELLED') {
    detailSentence = order.cancellation_reason
      ? `Reason: ${order.cancellation_reason}.`
      : 'It has been cancelled.';
  } else if (order.rider_id && eta) {
    detailSentence = `A rider is assigned and the estimated arrival is ${eta.eta_minutes} minute(s) (${eta.distance_km} km away).`;
  } else if (order.status === 'READY') {
    detailSentence = `Dispatch status is ${order.dispatch_status}; we are assigning the nearest available rider.`;
  } else if (order.status === 'PLACED') {
    detailSentence = 'It is waiting for payment confirmation before the restaurant can accept it.';
  } else if (order.status === 'ACCEPTED') {
    detailSentence = eta
      ? `The restaurant is preparing your food (estimated arrival in ${eta.eta_minutes} minute(s)).`
      : 'The restaurant is preparing your food.';
  }

  if (delay.is_delayed && !detailSentence.includes(delay.reason_code)) {
    detailSentence += ` Note: ${delay.reason_code} — ${delay.explanation}`;
  }

  return `${statusSentence} ${detailSentence}`.trim();
}

async function askSupport({ question, orderId, user }) {
  if (!orderId) {
    throw new AppError(400, 'ORDER_ID_REQUIRED', 'order_id is required to answer order support questions');
  }

  // Verify access and gather authoritative baseline data using real tools
  const toolCalls = [];
  const orderDetails = await executeSupportTool('get_order_details', { order_id: orderId }, user);
  if (orderDetails.error) {
    throw new AppError(
      orderDetails.code === 'FORBIDDEN' ? 403 : 404,
      orderDetails.code || 'ORDER_NOT_FOUND',
      orderDetails.error
    );
  }
  const trackingData = await executeSupportTool('get_order_tracking', { order_id: orderId }, user);
  const delayData = await executeSupportTool('classify_order_delay', { order_id: orderId }, user);

  toolCalls.push(
    { name: 'get_order_details', args: { order_id: orderId }, result: orderDetails },
    { name: 'get_order_tracking', args: { order_id: orderId }, result: trackingData },
    { name: 'classify_order_delay', args: { order_id: orderId }, result: delayData }
  );

  // If Gemini API key is configured, run genuine Gemini function-calling loop
  if (config.GEMINI_API_KEY) {
    try {
      const llmToolCalls = [];
      const contents = [
        {
          role: 'user',
          parts: [{ text: `Order ID: ${orderId}\nCustomer question: ${question}` }],
        },
      ];

      let finalAnswer = null;
      for (let turn = 0; turn < 4; turn += 1) {
        const result = await callGemini({ contents });
        const candidate = result.candidates?.[0];
        const parts = candidate?.content?.parts || [];

        const fnCalls = parts.filter((p) => p.functionCall);
        if (fnCalls.length === 0) {
          finalAnswer = parts
            .filter((p) => p.text)
            .map((p) => p.text)
            .join('\n')
            .trim();
          break;
        }

        contents.push({ role: 'model', parts });

        const responseParts = [];
        for (const call of fnCalls) {
          const { name, args } = call.functionCall;
          const toolResult = await executeSupportTool(name, args, user);
          llmToolCalls.push({ name, args, result: toolResult });
          responseParts.push({
            functionResponse: {
              name,
              response: toolResult,
            },
          });
        }
        contents.push({ role: 'user', parts: responseParts });
      }

      if (finalAnswer) {
        return {
          answer: finalAnswer,
          order_id: orderId,
          status: orderDetails.status,
          eta: trackingData.eta || null,
          delay_classification: delayData,
          tool_calls: llmToolCalls.length > 0 ? llmToolCalls : toolCalls,
          grounded: true,
          mode: 'gemini_function_calling',
        };
      }
    } catch (err) {
      logger.warn('Gemini call failed; falling back to grounded deterministic answer', {
        error: err.message,
      });
    }
  }

  // Deterministic grounded fallback when GEMINI_API_KEY is not set or API fails
  return {
    answer: buildDeterministicAnswer({
      question,
      order: orderDetails,
      delay: delayData,
      eta: trackingData.eta || null,
    }),
    order_id: orderId,
    status: orderDetails.status,
    eta: trackingData.eta || null,
    delay_classification: delayData,
    tool_calls: toolCalls,
    grounded: true,
    mode: config.GEMINI_API_KEY ? 'deterministic_fallback_after_error' : 'deterministic_fallback',
  };
}

module.exports = {
  GEMINI_TOOL_DECLARATIONS,
  executeSupportTool,
  askSupport,
};
