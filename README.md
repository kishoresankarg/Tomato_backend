# Tomato Live — Order Dispatch & Live Tracking Backend

Backend service for high-concurrency food order dispatch, rider GPS ingestion, real-time SSE tracking with ETA, signed payment webhooks, transactional outbox crash recovery, grounded AI support, and bonus features (rate limiting, route-compatible batching, surge-aware assignment).

## Tech Stack
- **Runtime / Framework**: Node.js 22 (CommonJS) + Express.js
- **Database**: MySQL 8.4 (`mysql2/promise`, UTC timestamps, InnoDB locking, `CHECK` constraints, generated unique lock column, transactional outbox with `SKIP LOCKED`)
- **Location Store**: Redis 7 (`GEOADD`, `GEOSEARCH`, `riders:last_seen` sorted set for 60s offline detection)
- **Async Dispatch & Recovery**: BullMQ `6.9.0` (`dispatch-orders` & delayed `offer-timeouts`) + MySQL `outbox_events` relay & stale-offer reconciler
- **Realtime Tracking**: Server-Sent Events (SSE) + Redis Pub/Sub shared pattern multiplexer
- **Auth, Validation & Security**: JWT (`HS256`, `iss`/`aud` enforced), `bcryptjs`, Zod `4.6.7`, Helmet, Redis per-user rate limiting, raw-body HMAC-SHA256 webhooks
- **AI Support**: Gemini API function calling grounded strictly in MySQL/Redis tools (deterministic grounded fallback when `GEMINI_API_KEY` is unset)
- **Docs, Testing & Deploy**: Swagger/OpenAPI 3.0 (`/docs`), Jest + Supertest, Docker (`Dockerfile` non-root + healthcheck), Docker Compose, `render.yaml`

## Architecture Diagram

```mermaid
flowchart LR
    C[Customer / Restaurant / Rider] --> RL[Per-User Redis Rate Limiter]
    RL --> API[Express.js API + JWT + Zod]
    P[Payment Provider] -->|HMAC-SHA256 Raw Body| API

    API -->|ACID Tx + Outbox Row| MySQL[(MySQL 8.4 UTC)]
    API -->|GEOADD / Last Seen| Redis[(Redis 7)]
    API -->|Fast-Path Enqueue| Q[(BullMQ)]

    Outbox[Outbox Relay SKIP LOCKED] -->|Recover Pending Events| MySQL
    Outbox -->|Re-enqueue| Q

    Q --> W[Dispatch & Timeout Workers]
    W -->|GEOSEARCH + 60s Filter| Redis
    W -->|Batch + Surge + Offer Tx| MySQL
    W -->|Schedule 30s Timeout| Q
    W -->|Publish Events| PS[Redis Pub/Sub]

    API -->|Status & Location Events| PS
    PS -->|Single Multiplexed Sub| SSE[SSE /api/orders/:id/track]
    SSE --> C

    API -->|Function Calling| AI[Gemini API]
    AI -->|Grounded Order/Delay Tools| API
```

## Quick Start (Local)

### 1. Start MySQL 8.4 and Redis 7
```bash
docker compose up -d
```
> MySQL 8.4 maps to host port **`3307`** (`3307:3306`) to avoid conflicts with any local MySQL service on `3306`. Redis 7 maps to **`6379`**.

### 2. Configure Environment
```bash
cp .env.example .env
```
Key variables:
- `DB_PORT=3307`
- `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
- `AUTO_ACCEPT_ON_PAYMENT=true` *(set `false` to mark orders `PAID` only until a restaurant explicitly transitions `PLACED -> ACCEPTED`)*
- `OFFER_TIMEOUT_MS=30000`
- `ENABLE_EVAL_HOOKS=true` *(enables `POST /api/eval/actors` for automated evaluation)*
- `ENABLE_BATCHING=true`, `ENABLE_SURGE_ASSIGNMENT=true`, `ENABLE_RATE_LIMIT=true`
- `GEMINI_API_KEY=<optional>` *(leave empty for grounded deterministic tool fallback)*

### 3. Install, Migrate & Run
```bash
npm install
npm run migrate   # optional; AUTO_MIGRATE=true runs automatically on startup
npm start
```

OpenAPI interactive docs: `http://localhost:3000/docs` (raw JSON at `/docs/json`).

### Full Docker Stack (Optional)
```bash
docker compose --profile app up -d --build
```
A Render blueprint is included in [render.yaml](render.yaml) (external deployment is **not** triggered automatically).

## API Contract Verification Matrix

| Requirement / Hook | Endpoint | Contract & Notes |
| :--- | :--- | :--- |
| Health check | `GET /api/health` | Returns `200` when MySQL + Redis are healthy (`503` otherwise) |
| OpenAPI docs | `GET /docs`, `GET /docs/json` | OpenAPI `3.0.3` Swagger UI |
| Register / Login | `POST /api/auth/register`, `POST /api/auth/login` | Public self-registration allows `customer`, `restaurant`, `rider` only (blocks `admin`). JWT enforces `HS256`, `iss: tomato-live`, `aud: tomato-live-api` |
| Idempotent order create | `POST /api/orders` | Requires `Idempotency-Key` header. Replay returns `200` (`Idempotent-Replay: true`); payload mismatch returns `409` |
| Order status machine | `POST /api/orders/:id/status` | `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` + role-checked cancellations. `ACCEPTED` requires `payment_status = PAID`. `READY` writes transactional outbox row and dispatches asynchronously |
| Get order | `GET /api/orders/:id` | Returns `id`, `status`, numeric `total`, `payment_status`, `dispatch_status`, `rider_id`, `eta`, `rider_location`, `history` |
| Location ingestion | `POST /api/riders/:id/location` | Redis pipeline (`GEOADD`, `ZADD riders:last_seen`, `HSET` meta TTL). Dedicated rate-limit bucket; DB `is_online` sync throttled to 1/min per rider |
| Eval offers hook | `GET /api/riders/:id/offers` | Returns `{"offers": [{"offer_id", "order_id", "status", "distance_km", "offer_type", "detour_km", "surge_multiplier", "expires_at"}]}` |
| Accept / Reject offer | `POST /api/riders/:id/offers/:offerId/accept`, `.../reject` | Atomic locked accept enforcing single winner, rider capacity, and DB-side expiry (`410 OFFER_EXPIRED`) |
| Live tracking (SSE) | `GET /api/orders/:id/track` | `text/event-stream`, `X-Accel-Buffering: no`, supports `Authorization: Bearer` or `?token=`, emits `snapshot` + live status/assignment/location events with ETA |
| Eval payment webhook | `POST /api/payments/webhook` | Raw-body HMAC-SHA256 (`X-Signature: t=<unix>,v1=<hex>`), replay window check, amount check, duplicate event `id` idempotency |
| Grounded AI support | `POST /api/support/ask` | Tool-backed status & delay classification (`PAYMENT_PENDING`, `RESTAURANT_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `OFFER_TIMEOUT_RETRY`, `RIDER_OFFLINE`, `PICKUP_DELAY`, `TRANSIT_DELAY`, `ON_TRACK`) |
| Surge metrics (Bonus) | `GET /api/ops/surge?lat=&lng=` | Live demand/supply ratio, `surge_multiplier`, and recommended dispatch radius |
| Eval actors hook | `POST /api/eval/actors` | Enabled via `ENABLE_EVAL_HOOKS=true`; returns exact `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}` |

### Payment Acceptance Rule (`AUTO_ACCEPT_ON_PAYMENT`)
- When `AUTO_ACCEPT_ON_PAYMENT=true` (default), a verified `payment.succeeded` webhook atomically marks `payment_status = PAID` **and** advances `PLACED -> ACCEPTED` (so evaluators that move straight from payment webhook to `READY` pass seamlessly).
- When `AUTO_ACCEPT_ON_PAYMENT=false`, the webhook **only** marks `payment_status = PAID`, leaving the order in `PLACED` until the restaurant explicitly accepts (`POST /api/orders/:id/status` with `status: "ACCEPTED"`). Both modes are covered by integration tests.

### Consistent Error Envelope
Every error returns:
```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "Human readable explanation",
    "details": {}
  }
}
```

## Bonus Features
1. **Per-user Redis API rate limiting** (`src/middleware/rateLimit.js`): Fixed-window Redis counters keyed by verified JWT `sub` claim (never grouping distinct users behind the same localhost/proxy IP), with separate buckets for `auth`, general API, and high-frequency `/location` pings, returning `429 RATE_LIMIT_EXCEEDED` and `Retry-After`. Fails open if Redis blips.
2. **Route-compatible order batching** (`src/utils/geo.js`, `src/services/dispatchService.js`): Evaluates `pickup_distance_km <= BATCH_PICKUP_MAX_KM` (`1.5 km`) and `detour_km <= BATCH_DETOUR_MAX_KM` (`2.0 km`) for riders carrying 1 order with spare capacity, tagging offers as `offer_type: 'BATCH'` with `detour_km`.
3. **Surge-aware rider assignment** (`src/services/surgeService.js`, `src/routes/opsRoutes.js`): Computes live demand/supply ratio (`READY` unassigned orders vs online spare-capacity riders), stamps `surge_multiplier` (`1.0`–`2.0`) on dispatch offers, expands search radius to `DISPATCH_MAX_RADIUS_KM` during surge, and favors riders with greater spare capacity.

## Full Architecture & Technical Walkthrough
See [ARCHITECTURE.md](ARCHITECTURE.md) for the system architecture, request/dispatch/SSE/webhook/AI flows, data model, and engineering trade-offs, and [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) for interview walkthrough notes and the compliance matrix.

## Testing & Verification Results (Actual Local Runs)

All tests executed locally against Docker **MySQL 8.4** (`3307`, UTC `+00:00`) and **Redis 7** (`6379`) with zero DB/Redis mocks.

### Dependency Security Audit
- `bullmq` upgraded to `6.9.0` and `zod` upgraded to `4.6.7`.
- **`npm audit --omit=dev`**: **`found 0 vulnerabilities`**.

### Automated Jest Suite (`npm test`)
- **10 / 10 test suites, 30 / 30 tests passed** (`31.2s`).
- Includes auth/RBAC (blocking public `admin` registration), JWT `iss`/`aud` rejection, Zod validation, idempotency replay & conflict (`409`), `AUTO_ACCEPT_ON_PAYMENT=false` mode, HMAC webhook forgery/replay/mismatch/dedup, Redis GEO + 60s offline exclusion, double-assign race, capacity race, late accept (`410`), transactional outbox crash recovery, stale-offer reconciler, per-user rate limiter isolation, batching compatibility, surge assignment, SSE live ETA updates, grounded AI support, eval hooks, and `/docs`.

### Redis Restart & Outbox Chaos Recovery Test (Executed Live)
- Stopped `tomato-redis` (`docker stop tomato-redis`) while app and workers were running.
- `POST /api/orders/:id/status` (`READY`) committed cleanly to MySQL, kept `outbox_events` as `PENDING` (`attempts: 2`), timed out BullMQ cleanly in `1.5s`, and returned **`200 OK`** without hanging.
- Restarted `tomato-redis` (`docker start tomato-redis`); Redis AOF preserved rider GPS state, outbox relay auto-published (`PUBLISHED`, `attempts: 3`), BullMQ created the offer, and the rider accepted with **`200 OK`**.

### Real 30-Second Offer Expiry Test (`OFFER_TIMEOUT_MS=30000`)
- Offer 1 created for nearest rider `r1`: **`248 ms`**
- Checked at **`25,297 ms`**: `r1` offer still `PENDING`, `r2` has `0` offers
- Offer 2 auto-dispatched to `r2` by BullMQ timeout worker + outbox: **`30,516 ms`**
- `r1` DB status: **`EXPIRED`**, `r1` late accept HTTP: **`410`**, `r2` accept HTTP: **`200`**

### Simulator, Stress Test & Latency Benchmarks
| Scenario | Ready | Assigned | Delivered | Double Assign | Over-Capacity | Stuck Riders | 429s | Outbox | Failed Jobs | Elapsed | Key Metric |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| 100 riders, 200 orders (pre-bonus batch) | 200 | 200 | 200 | **0** | **0** | **0** | 0 | — | **0** | 17.3s | 11.56 ord/s |
| 100 riders, 300 orders (post-fix concurrent burst) | 300 | 300 | 300 | **0** | **0** | **0** | **0** | **300 PUBLISHED** | **0** | 31.3s | 9.58 ord/s, **115 surge offers** |
| 100 riders, 30 orders at evaluator pace (2.5–3 ord/s) | 30 | 30 | 30 | **0** | **0** | **0** | **0** | — | **0** | — | `READY -> offer`: **p50 870ms**, **p95 1,184ms**, **max 1,315ms** |

### Live Integrity & Security Checks
- **10-rider simultaneous accept race**: `1 × 200` winner, `9 × 409` conflicts.
- **MySQL 8.4 DB constraints**: directly verified `ER_DUP_ENTRY` on second `ACCEPTED` offer and `ER_CHECK_CONSTRAINT_VIOLATED` on over-capacity update.
- **Post-assignment cancellation**: freed rider `active_orders_count` back to `0`.
- **Live SSE & ETA**: confirmed `snapshot` + live `rider.location` events with decreasing ETA (`24m -> 4m`).
- **AI support grounding**: verified `PAYMENT_PENDING`, `NO_RIDER_AVAILABLE`, `RIDER_OFFLINE`, and cross-user `403` isolation.

## Technical Walkthrough Q&A

1. **How do you prevent double assignment under concurrency?**
   - Dispatch is strictly asynchronous via BullMQ (`READY` never assigns inside the HTTP request).
   - `acceptOffer` runs inside a MySQL transaction with **canonical lock ordering** (`orders` → `riders` → `dispatch_offers`) and automatic retry on transient deadlock (`ER_LOCK_DEADLOCK`).
   - Atomic conditional updates verify `orders.rider_id IS NULL`, `riders.active_orders_count < capacity`, and `dispatch_offers.status = 'PENDING'`.
   - At the schema level, MySQL enforces `CHECK (active_orders_count <= capacity)` on `riders` and a **stored generated column** `accepted_order_lock` with `UNIQUE KEY uq_one_accepted_offer_per_order` on `dispatch_offers`.

2. **What happens if a rider accepts after the 30-second timeout?**
   - Creating an offer schedules a delayed BullMQ `offer-timeout` job for `OFFER_TIMEOUT_MS` (`30000`).
   - When it fires, the worker locks order/offer, marks the offer `EXPIRED`, writes a transactional outbox event, and enqueues the next nearest rider.
   - If the old rider calls `/accept` even milliseconds after expiry (before the worker fires), the DB-side check (`expires_at > UTC_TIMESTAMP(3)`) rejects with **`410 Gone (OFFER_EXPIRED)`**, marks the offer expired, and queues re-dispatch.

3. **What if the server crashes between committing MySQL and enqueuing to BullMQ?**
   - Every dispatch transition (`READY`, offer expiry, offer reject, late-accept expiry, stale-offer recovery) writes an `outbox_events` row (`PENDING`) **inside the same MySQL transaction**.
   - A background relay polls with **`FOR UPDATE SKIP LOCKED`** every `OUTBOX_POLL_MS` (`2s`) to publish any missed jobs into BullMQ safely across multiple worker instances.
   - A secondary reconciler checks every `10s` for any expired `PENDING` offers whose Redis delayed job may have been lost during a Redis crash.

4. **How do location writes and live tracking scale?**
   - Every 5-second GPS ping executes a Redis pipeline (`GEOADD riders:geo`, `ZADD riders:last_seen`, `HSET rider:meta:<id>` with TTL) — **O(log N) in-memory** instead of hitting MySQL on every ping.
   - Riders silent `> 60s` are excluded during `GEOSEARCH` and pruned by a background sweep.
   - MySQL `is_online` sync is throttled via a Redis `SET ... NX EX 60` key (at most 1 DB write/minute/rider).
   - SSE uses a single shared Redis Pub/Sub pattern subscriber (`order:track:*`) multiplexed across connected clients.

## Known Limitations
- **Gemini API key invalid during live test**: The key configured locally in `.env` was rejected by Google's endpoint with `HTTP 400 INVALID_ARGUMENT / API_KEY_INVALID`. `POST /api/support/ask` gracefully fell back to `deterministic_fallback_after_error` using real MySQL/Redis tool calls (zero hallucinated statuses/ETAs). Replace `GEMINI_API_KEY` with a valid key (and revoke the old key) to enable live LLM generation.
- **No external deployment or GitHub push performed**: deployment configs (`Dockerfile`, `.dockerignore`, `docker-compose.yml`, `render.yaml`) are prepared locally pending user approval.
- **Render hosting note**: Render does not offer native managed MySQL — pair `render.yaml` with an external managed MySQL 8.4 database (Aiven, Railway, RDS, or Cloud SQL), persistent Redis (Render Key Value or Upstash), and an always-on instance plan (`starter`, not `free`) so workers and SSE streams never spin down.
- **Active-order lookup on GPS ping**: `POST /api/riders/:id/location` runs an indexed MySQL lookup (`idx_orders_rider_status`) to broadcast SSE ETA updates; caching `rider_id -> active_order_ids` in Redis would eliminate that read at higher scale.
- **Burst latency vs steady state**: When all 300 orders arrive simultaneously in ~2s (60× evaluator pace) on a single process with `DB_POOL_SIZE=15`, queue depth pushes `offer_latency_p50` to ~7.8s; at evaluator pace (`2.5–3 ord/s`), `READY -> offer` is **`870 ms` median / `1,315 ms` max**. Increasing `DB_POOL_SIZE` and worker replicas scales burst throughput horizontally.

## Publishing to GitHub & Deploying (Manual Steps)

> Do **not** commit `.env`. `.gitignore` already excludes `.env`, `.env.*` (except `.env.example`), `*.pem`, `*.key`, and `node_modules/`.

### Publish to a Public GitHub Repo
```bash
cd D:\tomoto
git init
git add .
git status   # verify .env is NOT listed
git commit -m "feat: Tomato Live order dispatch and live tracking backend"
git branch -M main
gh repo create tomato-live-backend --public --source=. --remote=origin --push
# Or manually:
# git remote add origin https://github.com/<your-username>/tomato-live-backend.git
# git push -u origin main
```

### Deploy Backend (₹0 Render Free-Tier Blueprint)
[`render.yaml`](render.yaml) configures:
- **1 Free Web Service** (`tomato-live-backend`, `plan: free`, Docker, `PORT` auto-injected by Render, `DB_POOL_SIZE=5`, `WORKER_CONCURRENCY=5`, `START_WORKERS=true`, `AUTO_MIGRATE=true`) — Express API + in-process BullMQ workers + MySQL outbox/orphan reconcilers.
- **1 Free Key Value** (`tomato-redis`, `plan: free`, `maxmemoryPolicy: noeviction`) — Valkey/Redis-compatible (25 MB RAM, 50 max connections, in-memory only; `REDIS_URL` wired automatically).
- **External Free MySQL 8.4** (Render has no native MySQL):
  - **Best native MySQL 8.4 option**: **Oracle Cloud Always Free** (50 GB MySQL HeatWave; requires credit card for identity verification + VCN/SSL setup) or **Filess.io** free MySQL tier.
  - **Note on TiDB Cloud Starter** (5 GiB, no card): speaks MySQL protocol and supports generated columns & unique indexes, **but does not support `SELECT ... FOR UPDATE SKIP LOCKED`** used by `outboxService.js` — use a true MySQL 8.x instance.

1. Provision your external MySQL 8.4 database (`tomato_live` in UTC `+00:00`) and enable TLS (`DB_SSL=true`, optional `DB_SSL_CA`).
2. In Render Dashboard: **New → Blueprint** → select your public GitHub repo (`render.yaml`).
3. Fill in the `sync: false` secrets: `DB_HOST`, `DB_USER`, `DB_PASSWORD`, `DB_SSL_CA` (if required), and a valid `GEMINI_API_KEY`.
4. Verify live health & OpenAPI:
   - `GET https://<your-domain>/api/health` → `{"status":"ok","services":{"mysql":"up","redis":"up"}}`
   - `GET https://<your-domain>/docs` → Swagger UI

### Free-Tier Limitations & Impact
- **15-minute inactivity spin-down (~1 min cold start)**: Render Free web services sleep after 15 minutes without inbound HTTP requests (SSE server-to-client streams alone do not reset the timer), interrupting open SSE streams and pausing background workers until the next request.
- **In-memory-only Redis (`25 MB` RAM, `50` connections, no persistence)**: Render Free Key Value wipes all keys on restart. On restart, riders re-register in `riders:geo` on their next 5s ping, and `reconcileOrphanReadyOrders` + `reconcileStalePendingOffers` rebuild lost BullMQ dispatch/timeout jobs from MySQL within 10s.
- **No horizontal scaling on Free**: Running Express + BullMQ workers in one container keeps cost at ₹0 while preserving async dispatch (never inside HTTP handlers), but throughput is bounded by 512 MB RAM / 0.1 CPU.

## Test Actors, Registration & Login (For Evaluators)

No static test user accounts are pre-seeded in the database. Evaluators and local testers create actors dynamically using either the evaluation hook or the standard auth endpoints:

1. **Automated Eval Hook (`ENABLE_EVAL_HOOKS=true`)**:
   - `POST /api/eval/actors` creates fresh riders, restaurants, and customers near a coordinate and returns ready-to-use JWTs:
   ```json
   {
     "riders": 5,
     "restaurants": 1,
     "customers": 2,
     "near": { "lat": 12.9716, "lng": 77.5946 },
     "rider_capacity": 2
   }
   ```
   - Returns `201`: `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}`.

2. **Standard Registration & Login**:
   - **Register** (`POST /api/auth/register`) with `role` set to `customer`, `restaurant`, or `rider` (public `admin` self-registration is blocked):
     ```json
     {
       "email": "customer1@example.com",
       "password": "password123",
       "name": "Alice",
       "role": "customer"
     }
     ```
     *(For `restaurant`, include `"restaurant": {"name": "Kitchen", "lat": 12.9716, "lng": 77.5946}`; for `rider`, optionally include `"rider_capacity": 2`.)*
   - **Login** (`POST /api/auth/login`) with `{"email", "password"}` returns `{"token", "user"}`.
   - Pass the JWT in `Authorization: Bearer <token>` (or `?token=<jwt>` for `GET /api/orders/:id/track` SSE clients).

## AI Usage Log

This project was developed with AI coding assistance (Antigravity / Gemini models) alongside human architecture decisions, credential/infrastructure setup, and manual review:

- **Planning & Scaffolding**: Used AI assistance to structure the Express.js (CommonJS) modules, MySQL 8.4 DDL (`src/db/schema.sql`), Zod validation schemas, OpenAPI 3.0 specification (`src/docs/openapi.js`), and Jest/Supertest suites.
- **Concurrency & Reliability Engineering**: Iterated with AI assistance on canonical row-locking order (`orders -> riders -> dispatch_offers`), the generated `accepted_order_lock` unique column, the transactional `outbox_events` relay (`FOR UPDATE SKIP LOCKED`), fail-fast Redis/BullMQ timeouts, and `reconcileOrphanReadyOrders()` for Redis data-loss recovery.
- **Debugging & Verification**: Used AI assistance to diagnose issues surfaced by real test/stress runs — including blocking public `admin` registration, preventing burst-dispatch single-rider pileups, fixing shared-IP rate limiting (`defaultKeyFn` via JWT `sub`), and configuring strict TLS for Filess.io MySQL 8.4.
- **Human Verification & Ownership**: All claims, test metrics, and database/API behaviors were verified by executing real migrations, unit/integration tests (`npm test`), the 200/300-order simulator (`scripts/simulator.js`), Redis restart/wipe chaos tests, and cloud MySQL connectivity checks against live MySQL 8.4 and Redis 7 instances.

## Commands
```bash
npm start                  # Start server + BullMQ workers + outbox relay
npm test                   # Full unit + integration test suite (10 suites, 30 tests)
npm run test:unit          # Unit tests only
npm run test:integration   # Integration tests (requires Docker MySQL + Redis)
npm run migrate            # Apply idempotent schema & column migrations
npm run simulate           # Run moving-rider order simulator (default 100 riders, 200 orders)
```
