# RelayPost — walkthrough

A plain-English tour so you can explain every part of this project and
defend the choices in an interview.

## The problem in one sentence

When something happens in your system (an order is created), other systems
need to hear about it over HTTP — and they might be down, slow, or broken
when you call, so "fire and forget" loses events.

## The mental model

Think of RelayPost as a post office with a very stubborn mail carrier:

- **Endpoints** are addresses that signed up for certain kinds of mail
  (event types). Each gets a secret stamp (signing secret) so it can prove
  a letter really came from us.
- **Events** are letters. Publishing one letter creates one **delivery**
  per subscribed address — the letter and all its deliveries are written to
  the database in a single transaction, so we never store a letter and
  forget to send it.
- **The workers** are the carriers — separate processes from the API,
  and you can run as many as you want. A worker *claims* a due letter
  first (a time-limited lease stamped on the row, see below), then tries
  to deliver it. Success (HTTP 2xx): done. Failure: write down what
  happened (status code, how long it took, the error), and schedule the
  next try further in the future. After 5 tries, the letter goes to the
  **dead-letter** pile, where an operator can **replay** it once the
  receiver is fixed. The API itself only accepts letters and files them;
  it never delivers.

## Why each design choice

**Why sign payloads, and why include a timestamp?**
Anyone can POST JSON to a receiver's URL and pretend to be us. The HMAC
signature proves the sender knew the endpoint's secret. Signing
`"<timestamp>.<body>"` instead of just the body stops replay attacks: an
attacker who captures a valid request can't resend it next week, because
the receiver rejects old timestamps and the attacker can't forge a new
signature for a fresh timestamp.

**Why exponential backoff with jitter?**
If a receiver is down, retrying every second wastes resources and can keep
a struggling server down. Doubling the wait each time (1s, 2s, 4s, 8s…)
backs off politely. Jitter (randomizing within the window) prevents the
"thundering herd": if 1,000 deliveries fail at once during a bad deploy,
without jitter all 1,000 retries hit at the same instant.

**Why is the queue a database table instead of Redis/a broker?**
Durability and simplicity at this scale. Deliveries are rows with a
`next_attempt_at`; polling an indexed query is plenty fast, survives
restarts for free, and the attempt log is just another table. The honest
tradeoff: SQLite serializes writers, so throughput is capped by one
database file on one host. WAL mode plus a busy timeout still lets a
handful of API and worker processes share that file safely — that's the
scale this design targets. The migration path beyond it is Postgres,
where the same claim protocol maps onto
`SELECT ... FOR UPDATE SKIP LOCKED` — and the code isolates all SQL in
`store.ts` so that's one file to change.

**How do several workers share the queue without stepping on each other?**
A worker doesn't just read a due row — it *claims* it. The claim is one
conditional `UPDATE` that sets `claimed_by` and `lease_expires_at` only
where the row is still pending and unclaimed (or its lease expired).
SQLite runs a single statement atomically, so when two workers race for
the same row, exactly one update matches; the other's changes zero rows
and it moves on. The lease is the second half: it's time-limited
(default 30s), the worker heartbeats to renew it while delivering, and
if the worker dies, the lease lapses and the next worker reclaims the
job. That's the standard lease pattern from systems like SQS visibility
timeouts, implemented with one column pair instead of a broker. The
API process can also embed a worker (`RELAYPOST_INPROCESS_WORKER=1`,
used by the demo), but the default topology keeps the tiers separate:
API enqueues, workers deliver.

**Why polling instead of setTimeout per delivery?**
Timers live in memory; a crash loses them and you'd have to rebuild the
schedule on boot. Polling makes the database the only source of truth —
restart the process and due deliveries are simply picked up.

**Why at-least-once instead of exactly-once?**
Exactly-once over HTTP is impossible: if the receiver processes the request
but the response is lost, the sender can't distinguish "never arrived" from
"arrived but unacknowledged," so it must retry and risk a duplicate. The
industry answer is at-least-once + deduplication: every delivery carries
`x-relaypost-event-id`, and receivers ignore IDs they've already processed.

**Why idempotency keys on publish?**
The same problem on the other side: if a publisher's request times out, it
retries — and without a key, we'd store the event twice and deliver
duplicates. With `Idempotency-Key`, the second publish returns the original
event and creates nothing.

**Why is the secret shown only once?**
Same reason API keys are shown once: if the list endpoint returned secrets,
anyone who compromises a read-only view gets signing keys. The secret is
returned at creation and never exposed again.

**Why auto-disable endpoints that keep dead-lettering?**
A receiver that is down for good otherwise keeps absorbing publish
fan-out and retry work forever, and its dead-letter queue grows until
nobody trusts it. The breaker counts *consecutive dead-lettered
deliveries* — a delivery only counts after it exhausted its full retry
budget, so transient flakiness never trips it, and any success resets
the count to zero. At the threshold (default 3, configurable,
`RELAYPOST_ENDPOINT_FAILURE_THRESHOLD`) the endpoint is paused:
publishing still stores events, but creates no deliveries for it, and
workers skip its pending deliveries in both scan and claim modes (the
claim UPDATE itself re-checks the endpoint is enabled, closing the
race where an endpoint is disabled between selecting and claiming).
Disabling is a pause, not a delete — history and pending work survive,
and `POST /endpoints/:id/enable` resumes with a fresh counter. Honest
limit: events published while disabled are not backfilled on re-enable.

**Why does the operator get an alert when the breaker trips?**
A paused endpoint nobody hears about stays paused while its events
pile up un-fanned-out — the log line only helps someone already
watching. So when (and only when) the breaker trips, the worker sends
one POST to the operator's own webhook (`RELAYPOST_ALERT_WEBHOOK_URL`:
a chat channel, an incident tool, anything that accepts a webhook).
The alert names the endpoint, its URL, the failure count, and the
time — never an event payload and never a signing secret, because the
operator needs to know *which receiver died*, not what it was being
sent. With `RELAYPOST_ALERT_WEBHOOK_SECRET` set, the alert is signed
with the exact same timestamped-HMAC scheme as deliveries, so the
receiving side reuses the same verification helper. Two deliberate
choices to be able to defend: the alert is sent exactly once per trip
(the store reports a trip only on the transition, so continued
failures while disabled can't spam, and a re-enable → re-trip alerts
again), and a failed alert never throws — it is logged
(`endpoint_alert_failed`) and the delivery outcome stands, because an
alerting outage must not corrupt delivery bookkeeping. The alert URL
is operator configuration rather than a user-registered endpoint, so
it is *not* SSRF-checked: pointing alerts at an internal ops system is
a legitimate operator choice.

**Why do alerts retry some failures but not others?** (added 2026-12-28)
The first version sent the alert exactly once, so an ops receiver that
was briefly down missed the one message that mattered. Now the alert
retries — but only the failures waiting can fix: a network error (no
answer at all), a 429 (the receiver asked for a pause), or a 5xx (the
receiver is struggling). Any other 4xx means the receiver actively
rejected this alert — wrong secret, bad payload, gone URL — and
re-sending the identical POST would only repeat the rejection, so it
is sent exactly once. Retries use the same jittered exponential
backoff as deliveries (`backoffDelayMs`), bounded by
`RELAYPOST_ALERT_MAX_ATTEMPTS` total POSTs (default 3), each retry is
logged (`endpoint_alert_retry_scheduled`), and the final log line
carries the real attempt count.

**Why is the alert written to an outbox before it is sent?** (added 2026-12-29)
The retry version above had a hole: the retries lived in one process's
memory, so a worker that exited mid-backoff lost the one alert that
mattered — and "the worker crashed" is exactly when you want the
alert. Now the trip writes a row to an `alert_outbox` table *first*
(status, payload, POSTs made, next-attempt time), and sending is
draining that row. The worker that tripped drains it immediately,
writing each retry's schedule into the row before it waits; every
worker tick also drains due pending rows, so any later process
resumes an alert an earlier one left behind and spends only the POST
budget it has left — `RELAYPOST_ALERT_MAX_ATTEMPTS` counts across
processes, not per process. The row ends `sent` or `dead` (actively
rejected, or budget spent) and is never sent again. This is the
transactional-outbox pattern: state first, side effect second, so a
crash can delay a side effect but not erase it. Verified live
2026-12-29: one process enqueued an alert in a file-backed database
and exited without sending; a second process resumed it over real
HTTP — the receiver got exactly one POST and the row ended `sent`,
`attempts: 1`. Honest limit: alert rows have no claim/lease, so two
workers draining in the same instant could both POST one alert —
alerts are at-least-once, like deliveries themselves.

**Why Fastify + node:sqlite?**
Fastify is fast, typed, and small. `node:sqlite` ships with Node 22+, so
the project has zero native dependencies — `npm install` just works, which
matters for anyone cloning it.

## Likely interview questions (with honest answers)

**"What happens if RelayPost crashes mid-delivery?"**
The attempt either got recorded or it didn't. If the receiver handled the
request but we crashed before recording, the delivery is still `pending`
and will be retried — a duplicate the receiver dedupes by event ID. Nothing
is lost, because state lives in SQLite, not memory.

**"How would you scale this to millions of events/day?"**
The worker tier already scales out on one host — start more `npm run
worker` processes and they split the queue by claiming leases. Past one
host: (1) Postgres instead of SQLite, where the same claim becomes
`SELECT ... FOR UPDATE SKIP LOCKED`; (2) concurrent attempts inside each
worker with a per-endpoint limit, so one slow receiver can't block the
jobs behind it (today each worker is sequential — a 5s timeout delays
its next claim; that's the first real bottleneck); (3) eventually a
broker (Kafka/SQS) if ordering or throughput demands it, keeping the
attempt log in a database.

**"Two workers see the same due delivery. Who delivers it?"**
Whoever's claim lands first. Claiming is a single conditional UPDATE —
it only matches a row that's pending and unclaimed (or whose lease
expired) — and SQLite executes it atomically, so the loser's update
affects zero rows and it takes the next job instead. A test runs two
workers concurrently over four jobs and asserts every job was attempted
exactly once.

**"What if a worker crashes while holding a job?"**
The job isn't lost and isn't stuck. The claim is a lease, not a lock:
it expires (30s by default), and then any worker can reclaim the job.
The crashed worker might actually have delivered it just before dying —
that's the at-least-once tradeoff, and receivers dedupe on
`x-relaypost-event-id`. While a worker is alive and delivering, it
heartbeats to renew the lease so a slow receiver doesn't cause a
premature reclaim.

**"A receiver is slow — 30 seconds per response. What breaks?"**
Deliveries time out at 5s (configurable) and retry, so a slow-but-working
receiver may get duplicates. And because the worker is sequential, one slow
endpoint delays others. Fix: concurrent delivery with a per-endpoint
concurrency limit. I kept it sequential for simplicity and correctness of
the attempt log; it's the first thing I'd change.

**"How do you prevent SSRF — someone registering http://169.254.169.254?"**
Two checks, because one check has a hole. At registration the URL is
validated: http(s) only, no credentials in the URL, no localhost/.local
names, literal IPs must be public (loopback, private, link-local —
169.254.169.254 is link-local — CGNAT, multicast, and documentation
ranges are all blocked, IPv6 included, with IPv4-mapped IPv6 judged by
its embedded address), and hostnames are resolved with *every* answer
required to be public. Then the deliverer re-resolves and re-checks on
every attempt, so a hostname that was public at registration and later
rebinds to a private address is blocked before any request is sent —
the attempt is recorded as `ssrf_blocked` and dead-letters normally.
Redirects are never followed (a 3xx is just a failed attempt), so a
public URL can't bounce a delivery into the LAN. The honest residual:
the check resolves DNS, then `fetch` resolves again to connect — the
production hardening step is pinning the connection to the validated
address. Local development opts out explicitly
(`RELAYPOST_ALLOW_PRIVATE_ENDPOINTS=1`); the demo uses that for its
in-process receiver, and it never applies to scheme/credential rules.

**"Why not just use a queue library / BullMQ / SQS?"**
For a production team, probably should. Building the core by hand was the
point: the retry scheduling, signing, and dead-letter semantics are the
parts a library hides, and now I can explain them. The store/worker split
means swapping the polling loop for a broker consumer is contained.

**"How are events ordered? Do receivers see them in publish order?"**
No ordering guarantee — retries mean event B can arrive before event A
finishes retrying. Webhook systems generally don't guarantee order;
receivers should use the event timestamp/ID and fetch current state if
order matters. Guaranteeing order per endpoint would mean serializing
deliveries per endpoint and blocking on failures — a real tradeoff, not a
free feature.

**"How do you know it's healthy in production?"**
Two surfaces. Structured JSON logs: one object per line for every request,
retry, success, and dead-letter, with IDs/status/latency as fields — so you
query by `event` or `deliveryId` instead of grepping prose, and no payloads
or secrets ever enter the logs. And `GET /metrics`: delivery success rate
(succeeded ÷ finished — pending deliveries aren't counted as failures, and
the rate is `null`, not 0, until something finishes), attempt breakdown by
2xx/4xx/5xx/network-error, latency p50/p95/p99, queue depth, dead-letter
count, and per-endpoint health so you can see *which* receiver is failing.
It also speaks Prometheus (`?format=prometheus`), omitting null gauges
rather than publishing a fake 0 that would page someone. Metrics are
computed from the attempt log in SQLite — the same table that records
retries — so they can't drift from reality.

**"How is it packaged / how would I run it in production?"**
A two-stage Dockerfile on the pinned `node:22-alpine` base: the first
stage installs the production dependency tree, the runtime stage copies
only dependencies, sources, and examples, and runs as the unprivileged
`node` user — never root. SQLite lives on a `/data` volume so deliveries
survive container restarts, and a Docker HEALTHCHECK polls `/health` —
deliberately the one unauthenticated route, so the check itself needs no
secret. No API key is baked into the image; it arrives via environment
at run time. `docker compose up --build` starts RelayPost plus the demo
receiver for a local end-to-end run. One honest scoping note: the
Compose stack enables the SSRF private-endpoint opt-out because the
receiver sits on the private container network — that flag is a
demo-stack setting, never a production one, and the Dockerfile itself
never sets it. The packaging files are covered by automated tests
(pinned base, non-root user, healthcheck, no baked-in secrets, volume,
Compose wiring) so a careless edit fails CI like a code regression.

**"What did you test, and how?"**
80 tests: unit tests for signing (tamper, wrong secret, replay window) and
backoff (ceiling, cap, jitter spread); API tests via Fastify injection
(auth, validation, fan-out, idempotency, replay conflicts); delivery
tests against a real local HTTP server that fails on cue — retry-then-
succeed, dead-letter after budget, replay reviving with history preserved,
connection-refused recorded as an attempt; metrics percentiles/rates/
windows/Prometheus and JSON log shape; SSRF tests with a stubbed
resolver — IP range classification, registration blocking, a rebinding
hostname blocked at delivery time with zero requests sent, and redirects
recorded but never followed; and packaging tests over the Dockerfile,
Compose file, and .dockerignore. No mocking of the HTTP layer in delivery
tests, because that's the part most likely to lie to you.

**"What's the weakest part?"**
Sequential worker + single shared API key + the SSRF check-then-connect
DNS race (validated-address pinning not implemented). All are documented
in the README's limitations rather than hidden — knowing where your
system breaks is part of engineering it.

## Numbers you can honestly cite

- 87 automated tests, all passing; CI runs typecheck + tests on push.
  Seven cover the durable alert outbox: the payload round-trips
  through the database pending and due, a trip's row ends `sent`
  after one POST, a 400 ends it `dead` after one POST, an exhausted
  transient budget ends it `dead` with the cumulative count, a fresh
  worker resumes an alert a dead process left pending and never
  re-sends it, and a resumed transient failure reschedules in the
  row and lands when due with its remaining budget.
  Sixteen cover operator alerts: the payload carries no secret or event
  data, a configured secret produces a signature the delivery verifier
  accepts (and a wrong secret fails), non-2xx and network failures
  return as results instead of throwing, exactly one alert fires per
  breaker trip, none fires when no webhook is configured, and a down
  alert receiver leaves the delivery outcome untouched. Eight of them
  cover alert retries: only network/429/5xx failures retry (a 400 is
  sent exactly once), the backoff waits are the hand-computed jittered
  values (50ms then 100ms at random = 0.5 over a 100ms base), an
  exhausted budget returns the real attempt count, and a deliverer
  whose first alert POST gets a 500 lands the retry and still
  dead-letters the delivery. The alert path was also verified live
  against a real local HTTP receiver on 2026-12-20 (one alert,
  signature valid, `endpoint_alert_sent` logged) and the retry path
  live on 2026-12-28 (receiver 500 → retry 200, 2 POSTs received,
  signature valid, `attempts: 2` in the sent log line).
  Five of them cover the distributed worker: no double-claim, expired
  leases reclaimable, heartbeat renewal, concurrent workers splitting
  jobs with no overlap, and dead-letter + replay under a claiming worker.
  Seven cover the endpoint circuit breaker, including an end-to-end run
  where a failing receiver dead-letters twice and the endpoint disables
  itself, after which a third event is stored with no delivery created.
- Demo: flaky receiver fails twice, third attempt succeeds; duplicate
  publish with the same idempotency key is deduplicated.
- Default retry budget: 5 attempts, backoff base 1s, cap 60s, full jitter.
- Load test (2026-12-18, loopback, small shared 1.5-vCPU VM, method in
  README): 200 events at concurrency 20 published at 607/s and all 200
  delivered end-to-end in 0.642s (312/s); 500 at concurrency 50
  published at 838/s, all delivered in 1.216s (411/s). Publish p95
  grows with concurrency (114ms → 325ms) — the single SQLite store is
  the bottleneck, and I say so instead of hiding it.
- No users, no production traffic — it's a portfolio project that
  implements the real semantics, and saying so plainly is stronger
  than inventing scale.
