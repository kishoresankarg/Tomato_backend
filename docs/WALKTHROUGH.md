# Tomato Live — Architecture & Technical Walkthrough

## 1. System Architecture

```mermaid
flowchart LR
    C["Customer / Restaurant / Rider"] --> RL["Per-User Redis Rate Limiter"]
    RL --> API["Express.js API (JWT + Zod)"]
    P["Payment Provider"] -->|"HMAC-SHA256 Raw Body"| API

    API -->|"ACID Tx + Outbox Row"| MySQL[("MySQL 8.4 UTC")]
    API -->|"GEOADD / last_seen"| Redis[("Redis 7 AOF")]
    API -->|"Fast-Path (1.5s timeout)"| Q[("BullMQ Queues")]

    Outbox["Outbox Relay (SKIP LOCKED)"] -->|"Recover PENDING"| MySQL
    Outbox -->|"Re-enqueue"| Q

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

## 2. Async Dispatch & Offer Timeout Flow

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant API as Express API
    participant DB as MySQL 8.4
    participant OB as Outbox Relay
    participant Q as BullMQ (Redis)
    participant W as Dispatch Worker
    participant R1 as Rider 1 (Nearest)
    participant R2 as Rider 2 (Next)

    R->>API: POST /api/orders/:id/status {status: READY}
    API->>DB: TX: UPDATE orders=READY + INSERT outbox_events (PENDING)
    DB-->>API: COMMIT
    API-->>Q: Fast-path enqueue (1.5s timeout)
    API-->>R: 200 OK (rider_id: null)
    Note over OB,Q: If Redis was down, OB retries via FOR UPDATE SKIP LOCKED once Redis recovers
    Q->>W: dispatch-order job
    W->>DB: TX: Lock order+rider, INSERT dispatch_offers (PENDING, expires=+30s)
    W->>Q: Schedule delayed offer-timeout (30s)
    Q-->>W: offer-timeout fires at 30s
    W->>DB: TX: Mark R1 EXPIRED + INSERT outbox_events
    W->>Q: Re-enqueue dispatch-order
    R1->>API: Late POST /accept (after 30s)
    API-->>R1: 410 OFFER_EXPIRED (DB clock check)
    Q->>W: dispatch-order job (excludes R1)
    W->>DB: INSERT offer for R2
    R2->>API: POST /accept
    API->>DB: TX: orders->riders->offers FOR UPDATE + capacity++ + UNIQUE lock
    API-->>R2: 200 OK
```

## 3. Database Schema (MySQL 8.4, UTC)

| Table | Purpose | Key Integrity Constraints |
| :--- | :--- | :--- |
| `users` | Accounts (`customer`, `restaurant`, `rider`, `admin`) | `UNIQUE (email)` |
| `restaurants` | Restaurant metadata & pickup coordinates | `FK owner_id -> users.id` |
| `riders` | Capacity, live load, online presence | `CHECK (capacity >= 1)`, `CHECK (active_orders_count >= 0)`, `CHECK (active_orders_count <= capacity)` |
| `orders` | Core order lifecycle & idempotency | `UNIQUE (customer_id, idempotency_key)`, single `rider_id` FK |
| `order_status_history` | Append-only audit log of state transitions | `FK order_id -> orders.id`, indexed `(order_id, created_at)` |
| `dispatch_offers` | Offer records, batch/surge metadata, uniqueness lock | Generated `accepted_order_lock` + `UNIQUE (accepted_order_lock)` (prevents 2 accepted offers per order) |
| `payment_events` | Processed webhook events (deduplication) | `PK (id)` (webhook event ID) |
| `outbox_events` | Transactional outbox for crash recovery | Indexed `(status, available_at)`, polled via `FOR UPDATE SKIP LOCKED` |

## 4. Walkthrough Interview Answers

### How do you prevent double assignment?
1. Dispatch is strictly async via BullMQ — HTTP handlers never assign riders inline.
2. `acceptOffer` runs inside a MySQL transaction with **canonical lock order** (`orders` → `riders` → `dispatch_offers`) and automatic retry on transient deadlock (`ER_LOCK_DEADLOCK`).
3. Atomic conditional `UPDATE`s check `orders.rider_id IS NULL`, `riders.active_orders_count < capacity`, and `dispatch_offers.status = 'PENDING'`.
4. Schema-level backstops guarantee invariants even against raw SQL: `UNIQUE (accepted_order_lock)` on `dispatch_offers` and `CHECK (active_orders_count <= capacity)` on `riders`.

### What happens when a rider accepts after the 30-second timeout?
- Creating an offer schedules a delayed BullMQ `offer-timeout` job (`OFFER_TIMEOUT_MS=30000`).
- When it fires, the worker atomically marks the offer `EXPIRED` and writes a transactional outbox event to re-dispatch to the next nearest rider.
- If the rider calls `/accept` before the worker runs (milliseconds after expiry), MySQL's clock check (`expires_at > UTC_TIMESTAMP(3)`) fails, returns **`410 Gone (OFFER_EXPIRED)`**, expires the offer, and triggers re-dispatch.

### What happens if Node or Redis crashes between DB commit and queue publish?
- Every dispatch trigger writes an `outbox_events` row (`PENDING`) inside the **same MySQL transaction** as the order/offer update.
- Fast-path BullMQ enqueue and Redis Pub/Sub use short fail-fast timeouts (`1.5s` / `1.0s`), so `POST /api/orders/:id/status` still returns `200 OK` during a Redis outage instead of hanging.
- Once Redis recovers, the `FOR UPDATE SKIP LOCKED` relay publishes pending events to BullMQ, and a 10-second stale-offer reconciler catches any delayed timeout jobs lost during a Redis restart.
- Verified with a live `docker stop tomato-redis` → `READY` (`200`, outbox `PENDING`) → `docker start tomato-redis` → auto-recovery (`PUBLISHED`, offer created, rider accepted `200`, rider AOF location preserved).

### How do rider location writes and SSE tracking scale?
- 5-second GPS pings write via a Redis pipeline (`GEOADD`, `ZADD riders:last_seen`, `HSET` meta TTL) — **O(log N) in-memory**, never writing every ping to MySQL.
- Riders silent `> 60s` are excluded during `GEOSEARCH` and pruned by a background sweep.
- MySQL presence (`is_online`, `last_seen_at`) is throttled via `SET ... NX EX 60` (≤1 write/minute/rider).
- SSE uses **one** shared Redis Pub/Sub pattern subscriber (`order:track:*`) multiplexed across all open streams, with `X-Accel-Buffering: no` and 15s heartbeats.

## 5. Original Assessment Compliance Matrix

| Requirement | Status | Implementation / Evidence |
| :--- | :--- | :--- |
| M1 Auth, roles, validation, uniform errors | Done | JWT (`HS256`, `iss`/`aud`), RBAC (blocks public `admin` signup), Zod `4.6.7`, single `{error:{code,message,details}}` envelope |
| M2 Order state machine & idempotency | Done | `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` + cancellation rules, `UNIQUE(customer_id, idempotency_key)` |
| M3 Rider locations & 60s offline | Done | Redis GEO + `riders:last_seen` ZSET + periodic sweep |
| M4 Async dispatch, 30s timeout, race & capacity safety | Done | BullMQ + outbox recovery, real 30s expiry verified, 10-rider race (`1×200`, `9×409`), DB `UNIQUE`/`CHECK` constraints |
| M5 Realtime tracking & ETA | Done | SSE + Redis Pub/Sub multiplexer, verified decreasing ETA (`24m -> 4m`) |
| M6 Signed payment webhook | Done | Raw-body HMAC-SHA256 (`whsec_aiopen_r2_test`), replay window, amount check, dedup, `AUTO_ACCEPT_ON_PAYMENT` toggle |
| M7 AI support & delay classification | Done | Tool-backed Gemini function calling + deterministic grounded fallback + delay classifier (`PAYMENT_PENDING`, `NO_RIDER_AVAILABLE`, `RIDER_OFFLINE`, etc.) |
| Eval hooks (`/api/eval/actors`, `/offers`, `/webhook`, order JSON, `/docs`) | Done | Exact contracts verified live |
| G1 Race integration tests | Done | `tests/integration/dispatchRace.test.js` + 10-rider live race |
| G2 Simulator (100 riders, 200+ orders) | Done | `scripts/simulator.js` — 200 and 300 orders verified with 0 double assignments |
| Bonus: Rate limiting, route batching, surge assignment | Done | Per-user Redis rate limit, route detour batching, live demand/supply surge scoring |
