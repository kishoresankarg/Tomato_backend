const openapiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Order dispatch and live tracking backend built with Node.js, Express, MySQL 8.4, Redis GEO, BullMQ, SSE + Redis Pub/Sub, and Gemini API function calling.',
  },
  servers: [{ url: '/', description: 'Current server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'object', nullable: true },
            },
            required: ['code', 'message'],
          },
        },
      },
      Coordinate: {
        type: 'object',
        properties: {
          lat: { type: 'number', example: 12.9716 },
          lng: { type: 'number', example: 77.5946 },
        },
        required: ['lat', 'lng'],
      },
      OrderItem: {
        type: 'object',
        properties: {
          name: { type: 'string', example: 'Margherita Pizza' },
          quantity: { type: 'integer', minimum: 1, example: 2 },
          price: { type: 'number', minimum: 0, example: 12.5 },
        },
        required: ['name', 'quantity', 'price'],
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          rider_id: { type: 'string', format: 'uuid', nullable: true },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED'] },
          dispatch_status: { type: 'string', enum: ['UNASSIGNED', 'OFFERING', 'ASSIGNED', 'EXHAUSTED'] },
          total: { type: 'number', example: 25.0 },
          items: { type: 'array', items: { $ref: '#/components/schemas/OrderItem' } },
          pickup: { $ref: '#/components/schemas/Coordinate' },
          dropoff: { $ref: '#/components/schemas/Coordinate' },
          eta: {
            type: 'object',
            nullable: true,
            properties: {
              distance_km: { type: 'number' },
              eta_minutes: { type: 'integer' },
              eta_at: { type: 'string', format: 'date-time' },
              leg: { type: 'string' },
            },
          },
        },
        required: ['id', 'status', 'total'],
      },
    },
  },
  paths: {
    '/api/health': {
      get: {
        tags: ['Health'],
        summary: 'Readiness check for MySQL and Redis',
        responses: {
          200: { description: 'Service healthy' },
          503: { description: 'Service degraded' },
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant, rider, or admin user',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name', 'role'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 6 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
                  rider_capacity: { type: 'integer', minimum: 1, default: 2 },
                  restaurant: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      lat: { type: 'number' },
                      lng: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'User registered with JWT token' },
          409: { description: 'Email already exists' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate and receive JWT',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Authenticated' },
          401: { description: 'Invalid credentials' },
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order idempotently (requires Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'items'],
                properties: {
                  restaurant_id: { type: 'string', format: 'uuid' },
                  items: { type: 'array', items: { $ref: '#/components/schemas/OrderItem' } },
                  dropoff: { $ref: '#/components/schemas/Coordinate' },
                  total: { type: 'number' },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: 'Order created',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          200: { description: 'Idempotent replay returned existing order' },
          409: { description: 'Idempotency-Key reused with different payload' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order details including status, total, rider location, ETA, and history',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: {
            description: 'Order details',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          404: { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status according to state machine and payment rules',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Order status updated (READY enqueues async dispatch job)' },
          409: { description: 'Illegal transition or payment required' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Subscribe to real-time order tracking and ETA updates via SSE',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          {
            name: 'token',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'Optional JWT query token for EventSource clients',
          },
        ],
        responses: {
          200: { description: 'text/event-stream emitting snapshot, order.status, rider.assigned, rider.location' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping into Redis GEO and broadcast live ETA updates',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  heading: { type: 'number' },
                  speed: { type: 'number' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Location updated' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Dispatch'],
        summary: 'List active dispatch offers for a rider (automated test hook)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'include_all', in: 'query', schema: { type: 'boolean' } },
        ],
        responses: {
          200: {
            description: 'Offers list',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          offer_id: { type: 'string', format: 'uuid' },
                          order_id: { type: 'string', format: 'uuid' },
                          status: { type: 'string' },
                          expires_at: { type: 'string', format: 'date-time' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Dispatch'],
        summary: 'Accept a dispatch offer atomically with capacity and timeout checks',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          200: { description: 'Offer accepted and rider assigned' },
          409: { description: 'Order already assigned or rider at capacity' },
          410: { description: 'Offer expired' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Dispatch'],
        summary: 'Reject a pending dispatch offer and trigger re-dispatch',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          200: { description: 'Offer rejected' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Signed payment provider webhook (HMAC-SHA256 over "<t>.<rawBody>")',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1700000000,v1=<hex>' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string', format: 'uuid' },
                      amount: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Webhook processed (idempotent)' },
          401: { description: 'Invalid or replayed signature' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Ask AI support about order status or delay reason (grounded via function calling)',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  question: { type: 'string', example: 'Where is my order and why is it late?' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Grounded support response with delay classification' },
        },
      },
    },
    '/api/ops/surge': {
      get: {
        tags: ['Ops'],
        summary: 'Compute live demand/supply ratio and surge multiplier for an area',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'lat', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'lng', in: 'query', required: true, schema: { type: 'number' } },
          { name: 'radius_km', in: 'query', required: false, schema: { type: 'number' } },
        ],
        responses: {
          200: { description: 'Current surge metrics and recommended dispatch radius' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval Hooks'],
        summary: 'Seed test riders, restaurants, and customers (enabled via ENABLE_EVAL_HOOKS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer', default: 0 },
                  restaurants: { type: 'integer', default: 0 },
                  customers: { type: 'integer', default: 0 },
                  near: { $ref: '#/components/schemas/Coordinate' },
                  rider_capacity: { type: 'integer', default: 2 },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Created eval actors with JWT tokens' },
          404: { description: 'Eval hooks disabled' },
        },
      },
    },
  },
};

module.exports = openapiSpec;
