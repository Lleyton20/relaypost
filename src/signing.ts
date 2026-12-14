import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Generate a per-endpoint signing secret, e.g. "whsec_9f2c...". */
export function generateSecret(): string {
  return `whsec_${randomBytes(24).toString("hex")}`;
}

/**
 * Sign a payload the way Stripe-style webhook systems do: the HMAC covers
 * "<unix-timestamp>.<raw-body>", so a captured request cannot be replayed
 * later with a fresh timestamp, and the receiver can reject stale deliveries.
 */
export function signPayload(secret: string, body: string, timestampSeconds: number): string {
  const digest = createHmac("sha256", secret)
    .update(`${timestampSeconds}.${body}`)
    .digest("hex");
  return `t=${timestampSeconds},v1=${digest}`;
}

/** Verify a signature header. Exported for receivers and used in tests. */
export function verifySignature(
  secret: string,
  body: string,
  header: string,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const parts = Object.fromEntries(
    header.split(",").map((part) => {
      const [key, ...rest] = part.split("=");
      return [key?.trim(), rest.join("=").trim()];
    }),
  );
  const timestamp = Number.parseInt(parts.t ?? "", 10);
  const signature = parts.v1 ?? "";
  if (Number.isNaN(timestamp) || signature === "") return false;
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(signature, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
