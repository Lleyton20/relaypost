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
- **Observable** — structured JSON logs (one object per line) and a
  `/metrics` endpoint: delivery/attempt success rates, latency
  percentiles, dead-letter count, per-endpoint health, Prometheus format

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
npm test         # 30 tests
```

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
    W[Delivery worker] -->|poll due deliveries| DB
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
3. **Deliver.** A worker polls for due deliveries and POSTs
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

Delivery is **at-least-once**: if RelayPost crashes after a receiver handled
a request but before recording the result, the event is sent again.
Receivers should deduplicate on `x-relaypost-event-id` and verify the
signature (rejecting timestamps older than a few minutes) before trusting a
payload. `examples/receiver.ts` shows both.

## API reference

All endpoints except `GET /health` require header `x-api-key: <key>`.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/health` | Liveness check (no auth) |
| POST | `/endpoints` | Register endpoint `{url, eventTypes?}` → 201 with one-time `secret` |
| GET | `/endpoints` | List endpoints (secrets hidden) |
| GET | `/endpoints/:id` | Get one endpoint |
| DELETE | `/endpoints/:id` | Delete endpoint and its deliveries |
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

## Configuration

See [`.env.example`](.env.example). The knobs that matter:
`RELAYPOST_API_KEY`, `RELAYPOST_DB`, `RELAYPOST_MAX_ATTEMPTS`,
`RELAYPOST_BACKOFF_BASE_MS`, `RELAYPOST_BACKOFF_CAP_MS`,
`RELAYPOST_DELIVERY_TIMEOUT_MS`, `RELAYPOST_POLL_INTERVAL_MS`.

## Design decisions & tradeoffs

- **SQLite as the queue.** Deliveries are rows with a `next_attempt_at`; the
  worker polls an indexed query. For a single-node service this is simpler
  and more durable than an in-memory queue, and it makes the attempt log a
  plain table. The tradeoff: one writer, so horizontal scaling would mean
  moving to Postgres with `SELECT ... FOR UPDATE SKIP LOCKED` or a real
  broker. The store layer isolates that change.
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

## Scope & limitations

This is a focused, single-node implementation of the delivery core. It does
not include: multi-tenancy, endpoint health dashboards or alerting, payload
schema validation, ordering guarantees across events, or SSRF protection for
endpoint URLs (a production version must block private/loopback targets).
Those are deliberate cuts, listed here rather than hidden.

## Tests

```bash
npm test           # node:test via tsx
npm run typecheck
```

30 tests cover signature round-trip/tampering/replay-window, backoff
ceilings/cap/jitter spread, API auth, endpoint validation, subscription
fan-out, idempotent publish, retry-then-succeed, dead-letter + replay with
history preserved, network-error attempts, the attempt-log API, and
observability (percentiles, null-not-zero rates, status-class breakdown,
per-endpoint health, window filtering, Prometheus rendering, JSON logs).
Delivery tests run against a real local HTTP receiver, not mocks.

## Project layout

```
src/
  config.ts     environment configuration
  db.ts         SQLite schema
  store.ts      persistence: endpoints, events, deliveries, attempts
  signing.ts    HMAC-SHA256 signing + verification
  backoff.ts    exponential backoff with full jitter
  deliverer.ts  polling delivery worker
  logger.ts     structured JSON logging
  metrics.ts    percentiles + Prometheus exposition
  app.ts        Fastify HTTP API
  index.ts      entrypoint
examples/
  demo.ts       end-to-end demo (flaky receiver, retries, dedupe)
  receiver.ts   standalone signature-verifying receiver
test/           node:test suites
```

## License

MIT — see [LICENSE](LICENSE).
