# RelayPost

[![CI](https://github.com/Lleyton20/relaypost/actions/workflows/ci.yml/badge.svg)](https://github.com/Lleyton20/relaypost/actions/workflows/ci.yml)

**Webhooks that actually arrive** — a reliable webhook delivery service.
Register endpoints, publish events, and RelayPost delivers them with HMAC
signatures, jittered exponential-backoff retries, a full attempt log, and
dead-letter replay.

Built with TypeScript, Node.js, Fastify, and SQLite (`node:sqlite`, so there
are no native dependencies). Requires Node 22+.

- **Signed deliveries** — Stripe-style `t=<unix>,v1=<HMAC-SHA256>` header,
  replay-window protection, verification helper included
- **Retries that behave** — exponential backoff with full jitter, per-delivery
  attempt budget, then dead-letter state with one-call replay
- **Idempotent publishing** — publisher retries with the same
  `Idempotency-Key` create nothing new
- **Full attempt log** — status code, latency, and error for every try,
  queryable via API
- **At-least-once, honestly** — event IDs for receiver-side deduplication
- **Distributed workers** — the API only enqueues; any number of worker
  processes (`npm run worker`) claim deliveries with atomic, time-limited
  leases from the shared store, so the delivery tier scales out and a
  crashed worker's jobs are reclaimed automatically
- **Observable** — structured JSON logs (one object per line) and a
  `/metrics` endpoint: delivery/attempt success rates, latency
  percentiles, dead-letter count, per-endpoint health, Prometheus format
- **SSRF-guarded** — endpoint URLs are checked at registration and
  re-checked on every delivery attempt: private/loopback/link-local
  targets (including cloud metadata), local names, and URL credentials
  are rejected, DNS answers must be entirely public, and redirects are
  never followed
- **Circuit breaker for dead receivers** — an endpoint whose deliveries
  dead-letter 3 times in a row (configurable) is auto-disabled: new
  events stop fanning out to it and its pending deliveries pause, until
  an operator re-enables it with one call; any success resets the count
- **Operator alerts** — when the breaker trips, one signed alert POST
  goes to the operator's own webhook (`RELAYPOST_ALERT_WEBHOOK_URL`),
  carrying only which endpoint died and when — never an event payload
  or a secret; the alert is written to a **durable outbox** table
  before the first POST, transient failures (network, 429, 5xx) retry
  with jittered backoff up to a bounded, persisted budget, and any
  worker can resume an alert a crashed process left pending — a failed
  alert is logged and never changes a delivery outcome
- **Docker-ready** — a pinned Node 22 image (non-root user, `/health`
  healthcheck, SQLite on a named volume) plus a Compose stack that runs
  RelayPost and the demo receiver with one command

## Why this exists

Sending a webhook is easy. Sending one *reliably* is the interesting part:
receivers go down, deploys break endpoints, networks drop requests, and the
sender still owes the receiver the event. Production systems (Stripe, GitHub,
Shopify) solve this with signed payloads, retries with backoff, delivery
logs, and a way to replay what ultimately failed. RelayPost implements that
core loop end to end, small enough to read in one sitting.

## Demo (30 seconds)

One command boots RelayPost plus a deliberately flaky receiver that fails
twice before accepting. Real output (IDs shortened):

```bash
npm install
npm run demo
```

```text
[demo] registered endpoint ep_724d8043-…
[demo] published event evt_a9fa8c75-…
[demo] duplicate publish deduplicated: true
[receiver] attempt 1: signature valid
{"ts":"2026-12-14T13:53:34.783Z","level":"info","service":"relaypost","event":"delivery_retry_scheduled","eventId":"evt_a9fa8c75-…","nextAttempt":2,"maxAttempts":5,"delayMs":118,"statusCode":500,"error":null}
[receiver] attempt 2: signature valid
{"ts":"…","event":"delivery_retry_scheduled","nextAttempt":3,"delayMs":185,"statusCode":500}
[receiver] attempt 3: signature valid
[receiver] accepted: {"id":"evt_a9fa8c75-…","type":"order.created","data":{"orderId":1001,"total":59.99}}
{"ts":"…","event":"delivery_succeeded","attempt":3,"statusCode":200,"latencyMs":4}
[demo] delivery succeeded after 3 attempts: #1 HTTP 500 (6ms), #2 HTTP 500 (3ms), #3 HTTP 200 (4ms)
[demo] metrics: deliverySuccessRate=1 attempts=3 attemptSuccessRate=0.33 latency p50=4ms p95=6ms
```

What to notice: the duplicate publish is deduplicated, every attempt is
signature-verified by the receiver, retries back off instead of hammering,
the final attempt log shows exactly what happened, every worker event is
one structured JSON log line, and `/metrics` summarizes the run.

## Quickstart

```bash
npm install
npm run demo     # self-contained: boots RelayPost + a flaky receiver,
                 # publishes an event, retries until it lands
npm test         # 87 tests
npm start        # API only (enqueues) — plus, in a second terminal:
npm run worker   # worker process that claims and delivers jobs
```

## Run it with Docker

No Node install needed — one command builds the image and starts
RelayPost plus the demo receiver:

```bash
docker compose up --build
# RelayPost API on http://localhost:3000, receiver on http://localhost:4000
```

Register the receiver as an endpoint and publish an event:

```bash
curl -X POST localhost:3000/endpoints \
  -H 'x-api-key: dev-only-key' -H 'content-type: application/json' \
  -d '{"url":"http://receiver:4000/hook","eventTypes":["order.created"]}'

curl -X POST localhost:3000/events \
  -H 'x-api-key: dev-only-key' -H 'content-type: application/json' \
  -d '{"type":"order.created","payload":{"orderId":1001,"total":59.99}}'
```

Deliveries persist in the `relaypost-data` volume, so they survive
`docker compose down` / `up` cycles (`down -v` wipes them). The stack
uses a throwaway default API key — override it with
`RELAYPOST_API_KEY=<your-key> docker compose up`. Two honest notes:
the Compose file enables the SSRF private-endpoint opt-out **only**
so RelayPost can reach the receiver on the private container network
(the same explicit opt-out the local demo uses — never enable it in
production), and the image runs the TypeScript sources via `tsx`,
matching `npm start`; there is no separate compile step to drift.
The Dockerfile's safety properties (pinned base image, non-root user,
healthcheck, no baked-in secrets) are covered by automated packaging
tests in `test/docker.test.ts`.

Run the service itself:

```bash
RELAYPOST_API_KEY=choose-a-key npm start          # API on :3000
RELAYPOST_SECRET=<endpoint-secret> npm run receiver   # demo receiver on :4000
```

Register an endpoint and publish an event:

```bash
curl -X POST localhost:3000/endpoints \
  -H 'x-api-key: choose-a-key' -H 'content-type: application/json' \
  -d '{"url":"http://localhost:4000/hook","eventTypes":["order.created"]}'
# -> 201 { "id": "ep_...", "secret": "whsec_...", ... }  (secret shown once)

curl -X POST localhost:3000/events \
  -H 'x-api-key: choose-a-key' -H 'content-type: application/json' \
  -H 'idempotency-key: order-1001-created' \
  -d '{"type":"order.created","payload":{"orderId":1001,"total":59.99}}'
# -> 202 { "event": {...}, "deliveries": [...] }
```

## How it works

```mermaid
flowchart LR
    P[Publisher] -->|POST /events| API[RelayPost API]
    API -->|event + deliveries<br/>one transaction| DB[(SQLite)]
    W[Delivery workers] -->|claim due deliveries<br/>with a lease| DB
    W -->|signed POST| R[Receiver]
    R -->|2xx| W
    R -->|5xx / timeout| W
    W -->|record attempt,<br/>schedule retry or dead-letter| DB
    O[Operator] -->|GET /deliveries<br/>POST replay| API
```

1. **Register** an endpoint with a URL and the event types it wants
   (`["*"]` for everything). RelayPost generates a signing secret and
   returns it once.
2. **Publish** an event. In one transaction, RelayPost stores the event and
   creates a pending *delivery* per subscribed endpoint. An optional
   `Idempotency-Key` header makes publisher retries safe: re-publishing the
   same key returns the original event and creates nothing new.
3. **Deliver.** A worker process claims a due delivery (see
   [Distributed workers](#distributed-workers)) and POSTs
   `{ id, type, createdAt, data }` with headers:
   - `x-relaypost-signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`
   - `x-relaypost-event-id`, `x-relaypost-delivery-id`, `x-relaypost-attempt`
4. **Retry.** Non-2xx responses, timeouts, and network errors schedule the
   next attempt with exponential backoff and full jitter
   (`delay ∈ [0, min(cap, base · 2^(attempt-1))]`). Every attempt is logged
   with status code, latency, and error.
5. **Dead-letter & replay.** After the attempt budget (default 5) the
   delivery is `dead`. Once the receiver is fixed,
   `POST /deliveries/:id/replay` re-queues it with a fresh budget; the
   attempt history is preserved.
6. **Circuit breaker.** Each dead-letter increments the endpoint's
   consecutive-failure counter and each success resets it. At the
   threshold (default 3, `RELAYPOST_ENDPOINT_FAILURE_THRESHOLD`; 0 turns
   the breaker off) the endpoint is disabled and an
   `endpoint_auto_disabled` warning is logged: publishing still stores
   events, but no new deliveries are created for that endpoint and its
   pending deliveries are not attempted. `POST /endpoints/:id/enable`
   re-enables it with the counter reset; `POST /endpoints/:id/disable`
   pauses an endpoint manually. Endpoint state (`disabled`,
   `disabledAt`, `consecutiveFailures`) is visible in the endpoint API
   and per-endpoint metrics, plus a `relaypost_endpoints_disabled`
   Prometheus gauge.
7. **Operator alert on a trip.** If `RELAYPOST_ALERT_WEBHOOK_URL` is
   set, the trip also sends exactly one alert POST to that
   operator-configured URL (a chat/ops webhook or incident tool):
   `{type, endpointId, endpointUrl, consecutiveFailures,
   failureThreshold, disabledAt}` — no event payload, no signing
   secret. With `RELAYPOST_ALERT_WEBHOOK_SECRET` set, the alert is
   signed with the same timestamped HMAC scheme as deliveries, so the
   receiver verifies it with the same helper. Continued failures while
   already disabled do not re-alert; re-enable → trip again alerts
   again. Since 2026-12-28 the alert itself retries transient failures
   — network errors, 429, and 5xx — with the same jittered exponential
   backoff as deliveries, up to `RELAYPOST_ALERT_MAX_ATTEMPTS` total
   POSTs (default 3; `RELAYPOST_ALERT_BACKOFF_BASE_MS` /
   `RELAYPOST_ALERT_BACKOFF_CAP_MS` tune the wait). A receiver that
   actively rejects the alert (any other 4xx) is not re-sent to:
   waiting would not change its answer. Each retry is logged
   (`endpoint_alert_retry_scheduled`) and the final log line carries
   the real attempt count. An alert that still fails is logged
   (`endpoint_alert_failed`) and swallowed — alerting never changes a
   delivery outcome.
8. **Durable alert outbox.** Since 2026-12-29 the alert is a row in
   the `alert_outbox` table *before* the first POST: status, POSTs
   made, last status/error, and the next-attempt time all live in
   SQLite. The tripping worker drains its row immediately (the retry
   loop above, with each retry's schedule written to the row before
   the wait), and every worker tick also drains due pending rows — so
   a process that exits mid-send or mid-backoff loses nothing: the
   next worker resumes the alert and spends only the POST budget it
   has left (`RELAYPOST_ALERT_MAX_ATTEMPTS` counts across processes).
   A row ends `sent` or `dead` (rejected, or budget spent) and is
   never sent again. Verified live 2026-12-29 with a file-backed
   database over real HTTP: one process enqueued an alert and exited
   without sending (simulated crash); a second process resumed it,
   the receiver got exactly 1 POST, and the row ended `sent` with
   `attempts: 1`. Verified live 2026-12-20 against a real local HTTP receiver (threshold set
   to 1 for the check; IDs shortened):

   ```text
   {"level":"warn","event":"endpoint_auto_disabled","endpointId":"ep_b0dc37b2-…","failureThreshold":1}
   {"level":"info","event":"endpoint_alert_sent","endpointId":"ep_b0dc37b2-…","statusCode":200}
   alert body: {"type":"endpoint.auto_disabled","endpointId":"ep_b0dc37b2-…","endpointUrl":"http://127.0.0.1:9/hook","consecutiveFailures":1,"failureThreshold":1,"disabledAt":"2026-12-21T05:54:00.259Z"}
   alert signature valid: true
   ```

   The retry path was verified live 2026-12-28 the same way, with the
   alert receiver answering 500 to the first POST and 200 to the retry:

   ```text
   {"event":"endpoint_alert_retry_scheduled","endpointId":"ep_a7aff65f-…","attempt":1,"nextAttempt":2,"delayMs":2,"statusCode":500,"error":"alert receiver answered HTTP 500"}
   {"event":"endpoint_alert_sent","endpointId":"ep_a7aff65f-…","statusCode":200,"attempts":2}
   alert POSTs received: 2, alert signature valid: true, delivery still dead-lettered
   ```

Delivery is **at-least-once**: if RelayPost crashes after a receiver handled
a request but before recording the result, the event is sent again.
Receivers should deduplicate on `x-relaypost-event-id` and verify the
signature (rejecting timestamps older than a few minutes) before trusting a
payload. `examples/receiver.ts` shows both.

## Distributed workers

RelayPost is a multi-tier system: the **API tier** only enqueues, and a
separate **worker tier** executes deliveries. Publishing an event writes
pending deliveries to the shared SQLite store (WAL mode); worker processes
claim and deliver them:

```bash
npm start            # API on :3000 — enqueues only
npm run worker       # worker process 1 (same RELAYPOST_DB)
npm run worker       # worker process 2 — as many as you need
```

Workers never coordinate with each other directly. A worker claims a job
with a single conditional `UPDATE` that stamps `claimed_by` and
`lease_expires_at` only if the row is still pending and unclaimed (or its
previous lease expired) — SQLite executes the statement atomically, so two
workers racing for the same job cannot both win. While delivering, the
worker heartbeats to renew its lease. If a worker dies mid-delivery, its
lease expires and another worker reclaims the job, which is what makes
delivery at-least-once rather than exactly-once; the existing HMAC signing
and per-attempt recording let receivers dedupe safely. Jobs that exhaust
their attempt budget land in the dead-letter state and can be replayed
from the API exactly as before.

The shared store is the queue — no extra broker to run. SQLite in WAL
mode with a busy timeout honestly supports this scale (a handful of API
and worker processes on one host); the claim protocol is the part that
would carry over unchanged if the store were swapped for Postgres.

For single-process local runs (and the demo), set
`RELAYPOST_INPROCESS_WORKER=1` to embed the worker in the API process
instead of running workers separately.

## API reference

All endpoints except `GET /health` require header `x-api-key: <key>`.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/health` | Liveness check (no auth) |
| POST | `/endpoints` | Register endpoint `{url, eventTypes?}` → 201 with one-time `secret` |
| GET | `/endpoints` | List endpoints (secrets hidden) |
| GET | `/endpoints/:id` | Get one endpoint |
| DELETE | `/endpoints/:id` | Delete endpoint and its deliveries |
| POST | `/endpoints/:id/disable` | Pause an endpoint (no fan-out, no attempts) until enabled |
| POST | `/endpoints/:id/enable` | Re-enable an endpoint and reset its failure counter |
| POST | `/events` | Publish `{type, payload}`; optional `Idempotency-Key` header → 202, or 200 if deduplicated |
| GET | `/events/:id` | Event plus its deliveries |
| GET | `/deliveries?status=pending\|succeeded\|dead` | List deliveries, optionally filtered |
| GET | `/deliveries/:id` | Delivery plus full attempt log |
| POST | `/deliveries/:id/replay` | Replay a dead delivery → 202 (409 if not dead) |
| GET | `/metrics` | Operator snapshot: success rates, latency p50/p95/p99, dead count, per-endpoint health. `?windowMinutes=60` windows attempts/latency; `?format=prometheus` returns Prometheus text |

## Observability

Two surfaces, both designed so an operator can answer "is delivery
healthy, and if not, which receiver is the problem?" without reading code:

- **Structured logs** — one JSON object per line (`ts`, `level`, `event`,
  plus IDs/status/latency fields) for every HTTP request, retry,
  success, and dead-letter. No payloads, secrets, or raw URLs in logs;
  route templates only. Pipe stdout to any log aggregator and query by
  `event` or `deliveryId`.
- **`GET /metrics`** — delivery success rate (succeeded ÷ finished;
  pending excluded, `null` until something finishes — never a fake 0),
  attempt success rate with a 2xx/4xx/5xx/network-error breakdown,
  latency mean/p50/p95/p99/max, queue depth (pending + due-now),
  dead-letter count, and a per-endpoint breakdown. Attempts/latency can
  be windowed (`?windowMinutes=60`); `?format=prometheus` emits the same
  snapshot as Prometheus gauges (null rates are omitted, not zeroed, so
  alerts don't fire on "no data yet"). Behind the API key — it exposes
  endpoint URLs and health.

## SSRF protection

RelayPost POSTs to URLs its callers choose, so an unchecked endpoint
could aim deliveries at the host's own network — the cloud metadata
service, loopback admin panels, private LAN services. The guard
(`src/ssrf.ts`) runs twice:

1. **At registration** — non-http(s) schemes, URLs with credentials,
   `localhost`/`.local` names, and literal private/loopback/link-local/
   multicast/documentation IPs are rejected; hostnames are resolved and
   *every* returned address must be public (a mixed answer is rejected).
2. **At delivery time** — DNS is re-resolved and re-checked on every
   attempt, so a hostname that was public at registration cannot later
   rebind to a private address. Redirects are never followed (a 3xx is
   recorded as a failed attempt), closing the redirect-into-the-LAN path.

Real responses under the default configuration:

```text
POST /endpoints {"url":"http://169.254.169.254/latest/meta-data"}
-> 400 {"error":"url host is a non-public IP address"}
POST /endpoints {"url":"http://localhost:4000/hook"}
-> 400 {"error":"url host must not be localhost or a local-network name"}
```

Local development against a receiver on the same machine opts out
explicitly with `RELAYPOST_ALLOW_PRIVATE_ENDPOINTS=1` (the demo does
this for its in-process receiver). That skips the IP/DNS checks only —
scheme and credential rules always apply. **Honest residual risk:** the
deliverer re-resolves for the check, then `fetch` resolves again to
connect; a determined attacker racing DNS between the two lookups is
the remaining gap, and the production hardening step is pinning the
connection to the validated address. Blocked deliveries are recorded as
failed attempts (`ssrf_blocked: …`) and dead-letter like any other
undeliverable endpoint — the request is never sent.

## Configuration

See [`.env.example`](.env.example). The knobs that matter:
`RELAYPOST_API_KEY`, `RELAYPOST_DB`, `RELAYPOST_MAX_ATTEMPTS`,
`RELAYPOST_BACKOFF_BASE_MS`, `RELAYPOST_BACKOFF_CAP_MS`,
`RELAYPOST_DELIVERY_TIMEOUT_MS`, `RELAYPOST_POLL_INTERVAL_MS`,
`RELAYPOST_ALLOW_PRIVATE_ENDPOINTS` (local dev only, see above),
`RELAYPOST_INPROCESS_WORKER` (embed the worker in the API process;
default off — run `npm run worker` processes instead),
`RELAYPOST_WORKER_LEASE_MS` (claim lease length for workers),
`RELAYPOST_WORKER_ID` (optional fixed worker identity),
`RELAYPOST_ENDPOINT_FAILURE_THRESHOLD` (consecutive dead-letters that
auto-disable an endpoint; default 3, 0 = never),
`RELAYPOST_ALERT_WEBHOOK_URL` (operator webhook alerted once when the
breaker trips; unset = log + metrics only; must be http(s) when set),
`RELAYPOST_ALERT_WEBHOOK_SECRET` (optional secret that HMAC-signs
alerts), `RELAYPOST_ALERT_MAX_ATTEMPTS` (total alert POSTs including
the first try, counted on the outbox row across all processes;
default 3, 1 = no retries), and
`RELAYPOST_ALERT_BACKOFF_BASE_MS` / `RELAYPOST_ALERT_BACKOFF_CAP_MS`
(alert-retry backoff; defaults 1000 / 30000). The alert URL is operator configuration, not a
user-registered endpoint, so it is deliberately not SSRF-checked — an
operator may legitimately alert an internal system.

## Design decisions & tradeoffs

- **SQLite as the queue.** Deliveries are rows with a `next_attempt_at`;
  workers poll an indexed query. For a single host this is simpler and
  more durable than an in-memory queue, and it makes the attempt log a
  plain table. The tradeoff: one database file serializes writers, so
  scaling past one host would mean moving to Postgres (the claim maps
  onto `SELECT ... FOR UPDATE SKIP LOCKED`) or a real broker. The store
  layer isolates that change.
- **Lease-based claiming.** Workers claim deliveries with an atomic
  conditional update and a time-limited lease, heartbeat-renewed while
  delivering (see Distributed workers above). A crashed worker's jobs
  free themselves when the lease lapses — no lock cleanup, no coordinator.
- **Polling over timers.** A 250ms poll survives restarts for free — due
  deliveries are just rows whose time has come. Per-delivery `setTimeout`
  would lose state on crash and need rebuilding on boot.
- **Full jitter.** When a receiver deploys a bad release, many deliveries
  fail together; without jitter their retries land in the same instant and
  hammer the receiver while it recovers.
- **Timestamped signatures.** Signing `"<timestamp>.<body>"` (the Stripe
  scheme) lets receivers reject replayed captures, not just forged ones.
- **At-least-once, honestly.** Exactly-once delivery over HTTP is not
  achievable; the contract is at-least-once plus event IDs for receiver-side
  deduplication, plus idempotency keys on the publish side.
- **Single shared API key.** Right scope for single-tenant. Multi-tenancy
  would start with per-tenant keys and endpoint ownership.
- **Dead-letter counting as the breaker signal.** The breaker counts
  *deliveries* that exhausted their whole retry budget, not individual
  failed attempts — one flaky afternoon of retries that eventually lands
  never trips it, and a single success clears the count. Disabling is
  a pause, not a delete: history, pending deliveries, and the signing
  secret all survive, and re-enabling is one call.

## Load test (measured, method included)

```bash
npm run loadtest -- --events 200 --concurrency 20
npm run loadtest -- --events 500 --concurrency 50
```

The harness boots RelayPost plus an always-accepting receiver in one
process on loopback, publishes at bounded concurrency, and waits until
every delivery succeeds. Measured 2026-12-18 on a small shared VM
(1.5 vCPU) — loopback only, so this is RelayPost + SQLite on one host,
not a network or production figure:

| Run | Publish | Publish latency p50 / p95 | End-to-end delivered |
|---|---|---|---|
| 200 events, concurrency 20 | 607/s, 0 failed | 22.4ms / 114.1ms | 200/200 in 0.642s (312/s) |
| 500 events, concurrency 50 | 838/s, 0 failed | 23.8ms / 325.4ms | 500/500 in 1.216s (411/s) |

What to notice: publish latency's tail grows with concurrency on this
small host (the single SQLite store serializes writes) — that is the
honest bottleneck, and the numbers vary run to run with host load.

## Scope & limitations

This is a focused, single-host implementation of the delivery core (the
API and worker tiers are separate processes; several workers can share
the store). It does
not include: multi-tenancy, endpoint health dashboards, payload
schema validation, or ordering guarantees across events. Alert
delivery is durable (the outbox above), but alert rows carry no
claim/lease: two workers draining the outbox in the same instant
could both POST the same alert, so alert receivers should treat
alerts as at-least-once, like deliveries. Events
published while an endpoint is disabled are stored but not fanned out
to it — re-enabling does not backfill them. SSRF protection
is included (see above) with one named residual risk: validated-address
pinning is not implemented, so the check-then-connect DNS race remains.
Those are deliberate cuts, listed here rather than hidden.

## Tests

```bash
npm test           # node:test via tsx
npm run typecheck
```

87 tests cover signature round-trip/tampering/replay-window, backoff
ceilings/cap/jitter spread, API auth, endpoint validation, subscription
fan-out, idempotent publish, retry-then-succeed, dead-letter + replay with
history preserved, network-error attempts, the attempt-log API,
observability (percentiles, null-not-zero rates, status-class breakdown,
per-endpoint health, window filtering, Prometheus rendering, JSON logs),
SSRF (IPv4/IPv6 range classification incl. IPv4-mapped addresses,
registration blocking, DNS-rebinding blocked at delivery time, redirects
never followed), and Docker packaging (pinned base image, non-root user,
`/health` healthcheck, no baked-in secrets, persistent volume, Compose
services and env wiring), and distributed workers (two workers cannot
claim the same job, an expired lease is reclaimable, heartbeats renew a
lease, concurrent workers split jobs with no overlap, and a claimed job
dead-letters and replays), and load-test helpers (concurrency bound
respected with order preserved, throughput/latency summary math,
null-not-zero rates when nothing ran), and the endpoint circuit
breaker (consecutive-failure counting with success reset, threshold 0
never trips, disabled endpoints get no fan-out and no attempts in
either worker mode, re-enable resets the counter, end-to-end
auto-disable against a failing receiver, disable/enable API with 404s,
metrics + Prometheus exposure), and operator alerts (payload carries
no secret or event data, signing verifiable with the delivery helper,
non-2xx/network failures returned — never thrown — exactly one alert
per trip, no alert when unconfigured, and a failing alert receiver
leaving the delivery outcome untouched), and alert retries (only
network/429/5xx retry, a 400 is sent exactly once, backoff delays are
the hand-computed jittered values, an exhausted budget returns the
real attempt count, and a deliverer-level retry that lands on the
second POST), and the durable alert outbox (the row is persisted
before any POST, a sent alert is never re-sent, a 400 ends the row
dead after one POST, an exhausted transient budget ends it dead with
the cumulative count, an alert left pending by a dead process is
resumed by a fresh worker, and a resumed transient failure
reschedules in the row and spends its remaining budget when due).
Delivery tests run against a
real local HTTP receiver, not mocks.

## Project layout

```
src/
  config.ts     environment configuration
  db.ts         SQLite schema
  store.ts      persistence: endpoints, events, deliveries, attempts, alert outbox
  signing.ts    HMAC-SHA256 signing + verification
  backoff.ts    exponential backoff with full jitter
  deliverer.ts  delivery worker (in-process scan + distributed claim modes)
  logger.ts     structured JSON logging
  metrics.ts    percentiles + Prometheus exposition
  ssrf.ts       endpoint-URL SSRF guard (registration + delivery re-check)
  loadtest.ts   bounded-concurrency runner + load-run summary math
  alerts.ts     operator alert webhook for circuit-breaker trips
  app.ts        Fastify HTTP API
  index.ts      API entrypoint (enqueues; worker embedded only if configured)
  worker.ts     standalone worker entrypoint (npm run worker)
examples/
  demo.ts       end-to-end demo (flaky receiver, retries, dedupe)
  load-test.ts  load harness (npm run loadtest -- --events N --concurrency C)
  receiver.ts   standalone signature-verifying receiver
test/           node:test suites
Dockerfile        pinned Node 22 image: non-root, /health healthcheck
docker-compose.yml  RelayPost + demo receiver, one-command local stack
```

## License

MIT — see [LICENSE](LICENSE).
