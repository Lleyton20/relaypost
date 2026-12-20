import Fastify, { type FastifyInstance } from "fastify";
import type { Config } from "./config.js";
import { silentLogger, type Logger } from "./logger.js";
import { toPrometheus } from "./metrics.js";
import { validateEndpointUrl, type ResolveFn } from "./ssrf.js";
import type { DeliveryStatus, Store } from "./store.js";

export interface AppOptions {
  /** DNS resolver override (tests); defaults to real DNS lookups. */
  resolveFn?: ResolveFn;
}

interface CreateEndpointBody {
  url?: unknown;
  eventTypes?: unknown;
}

interface PublishEventBody {
  type?: unknown;
  payload?: unknown;
}

export function buildApp(
  store: Store,
  config: Config,
  log: Logger = silentLogger,
  options: AppOptions = {},
): FastifyInstance {
  const app = Fastify({ logger: false });

  // Everything except /health requires the API key. A single shared key is
  // the right scope for a single-tenant service; per-tenant keys would be
  // the first change for a multi-tenant version.
  app.addHook("onRequest", async (request, reply) => {
    if (request.url === "/health") return;
    if (request.headers["x-api-key"] !== config.apiKey) {
      return reply.code(401).send({ error: "missing or invalid x-api-key header" });
    }
  });

  app.get("/health", async () => ({ status: "ok" }));

  // One structured line per request: route template (never the raw URL,
  // so no query strings or IDs leak into logs), status, and duration.
  app.addHook("onResponse", async (request, reply) => {
    log("info", "http_request", {
      method: request.method,
      route: request.routeOptions.url ?? "unmatched",
      statusCode: reply.statusCode,
      durationMs: Math.round(reply.elapsedTime * 10) / 10,
    });
  });

  // Operator metrics. Behind the API key like everything else except
  // /health: it exposes endpoint URLs and delivery health.
  //   GET /metrics                          -> JSON snapshot
  //   GET /metrics?windowMinutes=60         -> attempts/latency, last hour
  //   GET /metrics?format=prometheus        -> Prometheus text exposition
  app.get<{ Querystring: { windowMinutes?: string; format?: string } }>(
    "/metrics",
    async (request, reply) => {
      const { windowMinutes, format } = request.query;
      let window: number | null = null;
      if (windowMinutes !== undefined) {
        window = Number(windowMinutes);
        if (!Number.isInteger(window) || window <= 0 || window > 10_080) {
          return reply
            .code(400)
            .send({ error: "windowMinutes must be an integer between 1 and 10080" });
        }
      }
      if (format !== undefined && format !== "json" && format !== "prometheus") {
        return reply.code(400).send({ error: "format must be json or prometheus" });
      }
      const snapshot = store.metrics(Date.now(), window);
      if (format === "prometheus") {
        return reply.type("text/plain; version=0.0.4").send(toPrometheus(snapshot));
      }
      return snapshot;
    },
  );

  // --- endpoints -----------------------------------------------------------
  app.post<{ Body: CreateEndpointBody }>("/endpoints", async (request, reply) => {
    const { url, eventTypes } = request.body ?? {};
    if (typeof url !== "string") {
      return reply.code(400).send({ error: "url must be a valid http(s) URL" });
    }
    // SSRF guard: the URL is resolved and every address must be public
    // before the endpoint is stored. The deliverer re-checks at delivery
    // time, so a later DNS change (rebinding) is caught too.
    const check = await validateEndpointUrl(url, {
      allowPrivateEndpoints: config.allowPrivateEndpoints,
      resolveFn: options.resolveFn,
    });
    if (!check.ok) {
      return reply.code(400).send({ error: check.error });
    }
    const types =
      eventTypes === undefined ? ["*"] : eventTypes;
    if (
      !Array.isArray(types) ||
      types.length === 0 ||
      types.some((t) => typeof t !== "string" || t === "")
    ) {
      return reply
        .code(400)
        .send({ error: 'eventTypes must be a non-empty array of strings (use ["*"] for all)' });
    }
    const endpoint = store.createEndpoint(url, types as string[]);
    // The secret is returned once here; list/get never expose it again.
    return reply.code(201).send(endpoint);
  });

  app.get("/endpoints", async () =>
    store.listEndpoints().map(({ secret: _secret, ...rest }) => rest),
  );

  app.get<{ Params: { id: string } }>("/endpoints/:id", async (request, reply) => {
    const endpoint = store.getEndpoint(request.params.id);
    if (!endpoint) return reply.code(404).send({ error: "endpoint not found" });
    const { secret: _secret, ...rest } = endpoint;
    return rest;
  });

  app.delete<{ Params: { id: string } }>("/endpoints/:id", async (request, reply) => {
    if (!store.deleteEndpoint(request.params.id)) {
      return reply.code(404).send({ error: "endpoint not found" });
    }
    return reply.code(204).send();
  });

  // Circuit-breaker controls. Disabling pauses an endpoint immediately:
  // no new deliveries are fanned out to it and pending ones are not
  // attempted. Enabling resets its consecutive-failure counter.
  app.post<{ Params: { id: string } }>("/endpoints/:id/disable", async (request, reply) => {
    const endpoint = store.setEndpointDisabled(request.params.id, true, Date.now());
    if (!endpoint) return reply.code(404).send({ error: "endpoint not found" });
    const { secret: _secret, ...rest } = endpoint;
    return rest;
  });

  app.post<{ Params: { id: string } }>("/endpoints/:id/enable", async (request, reply) => {
    const endpoint = store.setEndpointDisabled(request.params.id, false, Date.now());
    if (!endpoint) return reply.code(404).send({ error: "endpoint not found" });
    const { secret: _secret, ...rest } = endpoint;
    return rest;
  });

  // --- events --------------------------------------------------------------
  app.post<{ Body: PublishEventBody }>("/events", async (request, reply) => {
    const { type, payload } = request.body ?? {};
    if (typeof type !== "string" || type === "") {
      return reply.code(400).send({ error: "type is required" });
    }
    if (payload === undefined) {
      return reply.code(400).send({ error: "payload is required" });
    }
    const idempotencyKey = request.headers["idempotency-key"];
    const result = store.publishEvent(
      type,
      payload,
      typeof idempotencyKey === "string" && idempotencyKey !== "" ? idempotencyKey : null,
    );
    return reply.code(result.deduplicated ? 200 : 202).send({
      event: result.event,
      deliveries: result.deliveries.map((d) => ({ id: d.id, endpointId: d.endpointId, status: d.status })),
      deduplicated: result.deduplicated,
    });
  });

  app.get<{ Params: { id: string } }>("/events/:id", async (request, reply) => {
    const event = store.getEvent(request.params.id);
    if (!event) return reply.code(404).send({ error: "event not found" });
    return { event, deliveries: store.deliveriesForEvent(event.id) };
  });

  // --- deliveries ----------------------------------------------------------
  app.get<{ Querystring: { status?: string } }>("/deliveries", async (request, reply) => {
    const { status } = request.query;
    if (status !== undefined && !["pending", "succeeded", "dead"].includes(status)) {
      return reply.code(400).send({ error: "status must be pending, succeeded, or dead" });
    }
    return store.listDeliveries(status as DeliveryStatus | undefined);
  });

  app.get<{ Params: { id: string } }>("/deliveries/:id", async (request, reply) => {
    const delivery = store.getDelivery(request.params.id);
    if (!delivery) return reply.code(404).send({ error: "delivery not found" });
    return { delivery, attempts: store.attemptsForDelivery(delivery.id) };
  });

  app.post<{ Params: { id: string } }>("/deliveries/:id/replay", async (request, reply) => {
    const existing = store.getDelivery(request.params.id);
    if (!existing) return reply.code(404).send({ error: "delivery not found" });
    if (existing.status !== "dead") {
      return reply
        .code(409)
        .send({ error: `only dead deliveries can be replayed (this one is ${existing.status})` });
    }
    const replayed = store.replayDelivery(existing.id);
    return reply.code(202).send({ delivery: replayed });
  });

  return app;
}
