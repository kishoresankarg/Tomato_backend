# Tomato Live — Architecture & Engineering Design

## 1. Architecture Overview

Tomato Live is structured as a modular single-deployable Node.js (CommonJS) backend (`src/server.js`) that runs the Express HTTP API alongside in-process BullMQ workers (`src/workers/dispatchWorker.js`) and MySQL recovery loops. Order dispatch **never** executes inside an HTTP request handler; `READY` transitions commit to MySQL with a transactional outbox record and enqueue asynchronous BullMQ jobs.

```mermaid
flowchart LR
    C["Customer / Restaurant / Rider"] --> RL["Per-User Redis Rate Limiter"]
    RL --> API["Express.js API (JWT + Zod)"]
    P["Payment Provider"] -->|"HMAC-SHA256 Raw Body"| API

    API -->|"ACID Tx + Outbox Row"| MySQL[("MySQL 8.4 UTC")]
    API -->|"GEOADD / last_seen"| Redis[("Redis 7")]
    API -->|"Fast-Path Enqueue (1.5s timeout)"| Q[("BullMQ Queues")]

    Outbox["Outbox Relay (SKIP LOCKED)"] -->|"Poll PENDING"| MySQL
    Outbox -->|"Re-enqueue"| Q
    Reconciler["Orphan & Stale Reconcilers"] -->|"Recover after Redis wipe"| MySQL

    Q --> W["Dispatch & Timeout Workers"]
    W -->|"GEOSEARCH + 60s Offline Filter"| Redis
    W -->|"Batch + Surge + Offer Tx"| MySQL
    W -->|"Schedule 30s Timeout Job"| Q
    W -->|"Publish"| PS["Redis Pub/Sub"]

    API -->|"Status / Location Events"| PS
    PS -->|"Single Pattern Sub (order:track:*)"| SSE["SSE /api/orders/:id/track"]
    SSE --> C

    API -->|"Function Calling"| AI["Gemini API"]
    AI -->|"Grounded DB/Redis Tools"| API
```

### Core Modules
- **HTTP & Middleware (`src/app.js`, `src/routes/`, `src/middleware/`)**: `helmet`, `cors`, `express.json` with `captureRawBody` (`src/middleware/rawBody.js`), Zod `validate`, JWT `authenticate`/`authorize`, Redis `createRateLimiter`, unified `errorHandler`, and Swagger UI at `/docs`.
- **Domain Services (`src/services/`)**: `authService`, `orderService`, `paymentService`, `locationService`, `dispatchService`, `dispatchQueue`, `outboxService`, `realtimeService`, `surgeService`, `delayClassifier`, `supportService`, and `evalService`.
- **Background Workers (`src/workers/dispatchWorker.js`)**: BullMQ `dispatch-orders` and `offer-timeouts` workers plus periodic offline-rider sweep (`15s`), outbox relay (`2s`), and stale-offer / orphan-order reconcilers (`10s`).

---

## 2. Order Creation & Asynchronous Dispatch Flow

```mermaid
sequenceDiagram
    participant C as Customer
    participant R as Restaurant
    participant API as Express API
    participant DB as MySQL 8.4
    participant OB as Outbox Relay
    participant Q as BullMQ (Redis)
    participant W as Dispatch Worker
    participant R1 as Rider 1 (Nearest)
    participant R2 as Rider 2 (Next)

    C->>API: POST /api/orders (Idempotency-Key)
    API->>DB: TX: INSERT orders (PLACED) + order_status_history
    API-->>C: 201 Created {id, status: PLACED, total}

    R->>API: POST /api/orders/:id/status {status: READY}
    API->>DB: TX: UPDATE orders=READY + INSERT outbox_events (PENDING)
    DB-->>API: COMMIT
    API-->>Q: Fast-path enqueue (1.5s timeout)
    API-->>R: 200 OK (rider_id: null)
    Note over OB,Q: If Redis was down, OB retries via FOR UPDATE SKIP LOCKED

    Q->>W: dispatch-order job
    W->>DB: TX: Lock order+rider, INSERT dispatch_offers (PENDING, +30s)
    W->>Q: Schedule delayed offer-timeout (30s)

    alt Timeout after 30s
        Q-->>W: offer-timeout fires
        W->>DB: TX: Mark R1 EXPIRED + INSERT outbox_events
        W->>Q: Re-enqueue dispatch-order
        R1->>API: Late POST /accept
        API-->>R1: 410 OFFER_EXPIRED
        Q->>W: dispatch-order (excludes R1)
        W->>DB: INSERT offer for R2
    end

    R2->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>DB: TX: FOR UPDATE (orders -> riders -> offers) + capacity++ + UNIQUE lock
    API-->>R2: 200 OK
```

### Concurrency & Double-Assignment Guarantees
1. **No synchronous dispatch**: `POST /api/orders/:id/status` commits `READY` + an `outbox_events` row and returns immediately with `rider_id: null`.
2. **Canonical lock order**: `acceptOffer()` (`src/services/dispatchService.js`) locks rows in fixed order — `orders` → `riders` → `dispatch_offers` — preventing deadlocks, with automatic retry (`withTransaction` in `src/config/db.js`) on `ER_LOCK_DEADLOCK` / lock wait timeouts.
3. **Conditional atomic updates**:
   - `UPDATE riders SET active_orders_count = active_orders_count + 1 WHERE id = ? AND active_orders_count < capacity`
   - `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = UTC_TIMESTAMP(3) WHERE id = ? AND status = 'PENDING' AND expires_at > UTC_TIMESTAMP(3)`
   - `UPDATE orders SET rider_id = ?, dispatch_status = 'ASSIGNED', ... WHERE id = ? AND rider_id IS NULL AND status = 'READY'`
4. **Database backstops**: `riders` enforces `CHECK (active_orders_count <= capacity)`, and `dispatch_offers` defines a stored generated column `accepted_order_lock` with `UNIQUE KEY uq_one_accepted_offer_per_order`, making two accepted offers for one order impossible at the storage layer.

---

## 3. Database Data Model (`src/db/schema.sql`)

All timestamps use `DATETIME(3)` in UTC (`UTC_TIMESTAMP(3)` in SQL and `timezone: 'Z'` in `mysql2/promise`).

```mermaid
erDiagram
    users ||--o{ restaurants : owns
    users ||--o| riders : "has profile"
    users ||--o{ orders : places
    restaurants ||--o{ orders : receives
    riders ||--o{ orders : delivers
    orders ||--o{ order_status_history : "logs transitions"
    orders ||--o{ dispatch_offers : "has offers"
    riders ||--o{ dispatch_offers : receives
    orders ||--o{ payment_events : "records webhooks"

    users {
        char_36 id PK
        varchar email UK
        enum role "customer|restaurant|rider|admin"
    }
    riders {
        char_36 id PK
        char_36 user_id UK
        int capacity
        int active_orders_count
        tinyint is_online
    }
    orders {
        char_36 id PK
        char_36 customer_id FK
        char_36 restaurant_id FK
        char_36 rider_id FK
        enum status "PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED"
        enum payment_status "PENDING|PAID|FAILED"
        enum dispatch_status "UNASSIGNED|OFFERING|ASSIGNED|EXHAUSTED"
        varchar idempotency_key
        char_64 request_hash
    }
    dispatch_offers {
        char_36 id PK
        char_36 order_id FK
        char_36 rider_id FK
        enum status "PENDING|ACCEPTED|REJECTED|EXPIRED|SUPERSEDED|CANCELLED"
        enum offer_type "SINGLE|BATCH"
        decimal surge_multiplier
        char_36 accepted_order_lock UK "GENERATED IF(status='ACCEPTED', order_id, NULL)"
    }
    outbox_events {
        char_36 id PK
        varchar event_type
        char_36 aggregate_id
        enum status "PENDING|PUBLISHED|FAILED"
        datetime available_at
    }
```

- **Idempotency**: `UNIQUE KEY uq_orders_customer_idempotency (customer_id, idempotency_key)` + `request_hash` (`409 IDEMPOTENCY_KEY_REUSED` on payload mismatch).
- **Audit trail**: `order_status_history` records every transition (`from_status`, `to_status`, `actor_id`, `actor_role`, `note`).

---

## 4. Redis, BullMQ & MySQL Outbox Recovery

### Redis Responsibilities (`src/services/locationService.js`, `src/services/dispatchQueue.js`, `src/middleware/rateLimit.js`)
- **Geospatial index (`riders:geo`)**: `GEOADD` stores `[lng, lat]` on every 5-second ping; `GEOSEARCH` finds nearest riders in `O(log N + M)`.
- **Offline detection (`riders:last_seen` ZSET + `rider:meta:<id>`)**: Scores track `Date.now()`; riders silent `> RIDER_OFFLINE_SECONDS` (`60s`) are filtered out on `GEOSEARCH` and pruned by `sweepOfflineRiders()`.
- **Queues**: BullMQ `dispatch-orders` (async rider selection/retries) and `offer-timeouts` (30s delayed expiration).
- **Rate limiting**: Per-user fixed-window counters (`ratelimit:<bucket>:<userId>:<windowId>`) keyed by verified JWT `sub` claim.

### Transactional Outbox & Redis Loss Recovery (`src/services/outboxService.js`)
- Every dispatch trigger (`READY`, offer expiry, offer reject, late-accept expiry) inserts an `outbox_events` row (`PENDING`) inside the same MySQL transaction.
- Fast-path `enqueueOrderDispatch` has a **1.5-second timeout** (`withTimeout`); if Redis is unreachable, HTTP requests return `200 OK` without hanging and the row stays `PENDING`.
- **Outbox relay**: Polls every `OUTBOX_POLL_MS` (`2s`) using `SELECT ... FOR UPDATE SKIP LOCKED` to publish missed events safely once Redis recovers.
- **Complete Redis wipe reconcilers**:
  - `reconcileStalePendingOffers()` expires `PENDING` offers whose BullMQ delayed timeout job was lost and enqueues re-dispatch.
  - `reconcileOrphanReadyOrders()` scans MySQL for unassigned `READY` orders lacking both an active `PENDING` offer and a `PENDING` outbox row, and re-enqueues them via `outbox_events` using MySQL as the source of truth.

---

## 5. SSE Tracking Flow (`src/routes/orderRoutes.js`, `src/services/realtimeService.js`)

1. Client connects to `GET /api/orders/:id/track` (JWT via `Authorization: Bearer` or `?token=` query parameter for browser `EventSource`).
2. Ownership/role is verified via `getOrderById()`; response sets `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, and `X-Accel-Buffering: no`.
3. `realtimeService` maintains **one** shared Redis Pub/Sub pattern subscriber (`PSUBSCRIBE order:track:*`) and multiplexes messages to in-memory `Map<orderId, Set<res>>`.
4. Immediately sends an initial `snapshot` event (status, rider location, ETA), followed by live `order.status`, `rider.assigned`, and `rider.location` events with recalculated Haversine + road-factor (`1.3×` at `25 km/h`) ETAs, plus `15s` heartbeats (`: heartbeat\n\n`).

---

## 6. Payment Webhook & AI Support Flow

### Payment Webhook (`src/routes/paymentRoutes.js`, `src/services/paymentService.js`)
1. `express.json({ verify: captureRawBody })` preserves exact raw bytes (`req.rawBody`).
2. `verifyWebhookSignature()` validates `X-Signature: t=<unix>,v1=<hex>` via `crypto.timingSafeEqual` over `<t>.<rawBody>` using `PAYMENT_WEBHOOK_SECRET` (`whsec_aiopen_r2_test`) and rejects timestamps outside `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` (`300s`).
3. Inside a MySQL transaction, `payment_events.id` deduplicates replayed webhooks, verifies `amount` matches `orders.total`, marks `payment_status = 'PAID'`, and (when `AUTO_ACCEPT_ON_PAYMENT=true`) advances `PLACED → ACCEPTED`.

### AI Support (`src/routes/supportRoutes.js`, `src/services/supportService.js`, `src/services/delayClassifier.js`)
1. Enforces order ownership (`403` for unrelated customers) before invoking tools.
2. Reads real state via grounded tools: `get_order_details`, `get_order_tracking`, `get_order_timeline`, and `classify_order_delay` (`PAYMENT_PENDING`, `RESTAURANT_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `OFFER_TIMEOUT_RETRY`, `RIDER_OFFLINE`, `PICKUP_DELAY`, `TRANSIT_DELAY`, `ON_TRACK`).
3. If `GEMINI_API_KEY` is configured, runs a multi-turn Gemini `generateContent` function-calling loop (`temperature: 0.1`); if `GEMINI_API_KEY` is unset or the API fails, falls back cleanly to `buildDeterministicAnswer()` using the same real tool outputs (`grounded: true`).

---

## 7. Engineering Trade-offs

| Decision | Benefit | Trade-off / Mitigation |
| :--- | :--- | :--- |
| **Native MySQL 8.4 over TiDB / PostgreSQL** | Supports `FOR UPDATE SKIP LOCKED`, `CHECK` constraints, and stored generated unique lock columns natively. | Requires external MySQL hosting on Render (e.g., Filess.io); mitigated with `DB_SSL=true` and `DB_POOL_SIZE=3`. |
| **Single deployable (API + Workers) on Render Free** | Fits ₹0 budget while keeping dispatch strictly asynchronous (BullMQ + outbox, never inline in HTTP). | Vertical scale only on free tier; `START_WORKERS=false` allows splitting web vs worker replicas on paid tiers. |
| **Render Free Web + Key Value** | Zero hosting cost; BullMQ, Redis GEO, and Pub/Sub all work out of the box. | Web service sleeps after 15 min idle (drops idle SSE); Key Value Free is in-memory only (25 MB, 50 connections). Mitigated via MySQL `reconcileOrphanReadyOrders` + `reconcileStalePendingOffers` and riders re-registering on their next 5s ping. |
| **Redis-first GPS pings + throttled DB sync** | Avoids MySQL write saturation on 5s pings (`GEOADD` + `SET ... NX EX 60` sync). | `POST /api/riders/:id/location` still runs an indexed MySQL read for active assigned orders to push SSE ETAs; can be moved to a Redis Set at higher scale. |
| **Fail-open per-user Redis rate limiter** | Prevents shared-IP `429`s behind localhost/proxies and avoids total downtime if Redis blips. | Relies on Redis availability for strict throttling during an outage. |
