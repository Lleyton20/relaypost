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
- **The worker** is the carrier. Every 250ms it asks the database "what's
  due?" and tries to deliver. Success (HTTP 2xx): done. Failure: write down
  what happened (status code, how long it took, the error), and schedule
  the next try further in the future. After 5 tries, the letter goes to
  the **dead-letter** pile, where an operator can **replay** it once the
  receiver is fixed.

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
`next_attempt_at`; polling an indexed query is plenty fast for a single
node, survives restarts for free, and the attempt log is just another
table. The honest tradeoff: SQLite has one writer, so this doesn't scale
horizontally. The migration path is Postgres with
`SELECT ... FOR UPDATE SKIP LOCKED` (multiple workers safely claiming
rows) — and the code isolates all SQL in `store.ts` so that's one file to
change.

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
Three steps: (1) Postgres instead of SQLite, workers claim rows with
`SKIP LOCKED` so many workers run in parallel; (2) partition deliveries by
endpoint so one slow receiver can't block others (today the worker is
sequential — a 5s timeout delays everything behind it; that's the first
real bottleneck); (3) eventually a broker (Kafka/SQS) if ordering or
throughput demands it, keeping the attempt log in a database.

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
48 tests: unit tests for signing (tamper, wrong secret, replay window) and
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

- 48 automated tests, all passing; CI runs typecheck + tests on push.
- Demo: flaky receiver fails twice, third attempt succeeds; duplicate
  publish with the same idempotency key is deduplicated.
- Default retry budget: 5 attempts, backoff base 1s, cap 60s, full jitter.
- No users, no production traffic, no benchmarks — it's a portfolio
  project that implements the real semantics, and saying so plainly is
  stronger than inventing scale.
