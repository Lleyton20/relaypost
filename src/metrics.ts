/**
 * Metrics snapshot types + pure helpers (percentiles, Prometheus
 * exposition). The store fills the snapshot from SQLite; everything
 * here is deterministic and unit-testable without a database.
 */

export interface LatencySummary {
  count: number;
  meanMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
}

export interface EndpointMetrics {
  endpointId: string;
  url: string;
  /** True when the endpoint is disabled (auto circuit breaker or manual). */
  disabled: boolean;
  /** Dead-lettered deliveries in a row; reset by any success. */
  consecutiveFailures: number;
  deliveries: { pending: number; succeeded: number; dead: number };
  attempts: number;
  /** Share of attempts that got a 2xx; null when there are no attempts. */
  attemptSuccessRate: number | null;
  lastAttemptAt: number | null;
}

export interface MetricsSnapshot {
  generatedAt: number;
  /** Attempt/latency window in minutes; null = all time. */
  windowMinutes: number | null;
  endpoints: number;
  events: number;
  deliveries: { pending: number; succeeded: number; dead: number; dueNow: number };
  /**
   * succeeded / (succeeded + dead) — of deliveries that reached a final
   * state, how many landed. Null until one finishes; pending deliveries
   * are excluded rather than counted as failures.
   */
  deliverySuccessRate: number | null;
  attempts: {
    total: number;
    succeeded: number;
    failed: number;
    /** 2xx share of attempts in the window; null when no attempts. */
    successRate: number | null;
    byStatusClass: { "2xx": number; "4xx": number; "5xx": number; networkError: number; other: number };
  };
  latency: LatencySummary;
  perEndpoint: EndpointMetrics[];
}

/** Nearest-rank percentile of an ascending-sorted array. */
export function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const rank = Math.ceil((p / 100) * sortedAsc.length);
  return sortedAsc[Math.min(Math.max(rank, 1), sortedAsc.length) - 1]!;
}

export function summarizeLatencies(latenciesMs: number[]): LatencySummary {
  if (latenciesMs.length === 0) {
    return { count: 0, meanMs: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null };
  }
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  const mean = sorted.reduce((sum, v) => sum + v, 0) / sorted.length;
  return {
    count: sorted.length,
    meanMs: Math.round(mean * 10) / 10,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted[sorted.length - 1]!,
  };
}

function gauge(name: string, help: string, value: number | null): string {
  // Prometheus has no null; omit the sample rather than publish a fake 0
  // for "no data yet" (a 0 success rate would page someone for nothing).
  if (value === null) return `# HELP ${name} ${help}\n# TYPE ${name} gauge\n`;
  return `# HELP ${name} ${help}\n# TYPE ${name} gauge\n${name} ${value}\n`;
}

/** Render the snapshot in Prometheus text exposition format. */
export function toPrometheus(m: MetricsSnapshot): string {
  const parts = [
    gauge("relaypost_endpoints", "Registered endpoints", m.endpoints),
    gauge(
      "relaypost_endpoints_disabled",
      "Endpoints currently disabled (auto circuit breaker or manual)",
      m.perEndpoint.filter((ep) => ep.disabled).length,
    ),
    gauge("relaypost_events_total", "Events published (all time)", m.events),
    gauge("relaypost_deliveries_pending", "Deliveries waiting or retrying", m.deliveries.pending),
    gauge("relaypost_deliveries_succeeded", "Deliveries that landed (all time)", m.deliveries.succeeded),
    gauge("relaypost_deliveries_dead", "Dead-lettered deliveries (all time)", m.deliveries.dead),
    gauge("relaypost_deliveries_due_now", "Pending deliveries due for an attempt now", m.deliveries.dueNow),
    gauge(
      "relaypost_delivery_success_rate",
      "Succeeded / (succeeded + dead); absent until a delivery finishes",
      m.deliverySuccessRate,
    ),
    gauge("relaypost_attempts_total", "Delivery attempts in window", m.attempts.total),
    gauge("relaypost_attempt_success_rate", "2xx share of attempts in window", m.attempts.successRate),
    gauge("relaypost_attempt_latency_p50_ms", "Median attempt latency in window", m.latency.p50Ms),
    gauge("relaypost_attempt_latency_p95_ms", "p95 attempt latency in window", m.latency.p95Ms),
    gauge("relaypost_attempt_latency_p99_ms", "p99 attempt latency in window", m.latency.p99Ms),
  ];
  return parts.join("");
}
