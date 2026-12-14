/**
 * Structured JSON logging: one JSON object per line, so logs can be
 * shipped to any aggregator and queried by field (event, deliveryId,
 * statusCode) instead of grepping prose.
 *
 * Callers must never pass payloads, secrets, or API keys as fields —
 * only IDs, counts, status codes, and timings.
 */
export type LogLevel = "info" | "warn" | "error";
export type LogFields = Record<string, string | number | boolean | null>;
export type Logger = (level: LogLevel, event: string, fields?: LogFields) => void;

export function createLogger(
  sink: (line: string) => void = (line) => console.log(line),
  now: () => number = Date.now,
): Logger {
  return (level, event, fields = {}) => {
    sink(
      JSON.stringify({
        ts: new Date(now()).toISOString(),
        level,
        service: "relaypost",
        event,
        ...fields,
      }),
    );
  };
}

/** A logger that discards everything (tests, embedding). */
export const silentLogger: Logger = () => {};
