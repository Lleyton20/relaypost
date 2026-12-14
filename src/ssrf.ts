import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * SSRF protection for endpoint URLs.
 *
 * RelayPost POSTs to URLs that API callers choose, so without checks an
 * endpoint could point at the host's own network: cloud metadata
 * (169.254.169.254), loopback admin panels, private LAN services. This
 * module is the guard, applied twice:
 *
 *   1. At registration (POST /endpoints) — bad targets never get stored.
 *   2. At delivery time (Deliverer) — DNS is re-resolved and re-checked
 *      on every attempt, so a hostname that pointed at a public IP at
 *      registration cannot later rebind to a private one.
 *
 * Rules: http(s) only, no URL credentials, no localhost/.local names,
 * and every resolved address must be a public IP. Redirects are handled
 * by the deliverer (never followed — see deliverer.ts).
 *
 * Local development against a receiver on the same machine opts out
 * explicitly with RELAYPOST_ALLOW_PRIVATE_ENDPOINTS=1; that skips the
 * IP/DNS checks only — protocol and credential rules always apply.
 */

export type ResolveFn = (hostname: string) => Promise<string[]>;

const defaultResolve: ResolveFn = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
};

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => acc * 256 + Number(part), 0) >>> 0;
}

function ipv4In(ip: string, base: string, prefixBits: number): boolean {
  const mask = prefixBits === 0 ? 0 : (0xffffffff << (32 - prefixBits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

/** Non-public IPv4 ranges: loopback, private, link-local, CGNAT,
 *  benchmarking/documentation, multicast, and reserved space. */
const IPV4_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this network" / unspecified
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT shared address space
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local (incl. cloud metadata 169.254.169.254)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF special registry
  ["192.0.2.0", 24], // TEST-NET-1 (documentation)
  ["192.88.99.0", 24], // deprecated 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2 (documentation)
  ["203.0.113.0", 24], // TEST-NET-3 (documentation)
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved (incl. 255.255.255.255 broadcast)
];

function isPublicIpv4(ip: string): boolean {
  return !IPV4_BLOCKED.some(([base, bits]) => ipv4In(ip, base, bits));
}

function expandIpv6(ip: string): number[] {
  // Returns the eight 16-bit groups. Handles "::" compression and a
  // trailing embedded IPv4 address (e.g. ::ffff:127.0.0.1).
  let rest = ip.toLowerCase();
  const v4Match = rest.match(/(\d+\.\d+\.\d+\.\d+)$/);
  let v4Groups: number[] = [];
  if (v4Match) {
    const n = ipv4ToInt(v4Match[1]!);
    v4Groups = [(n >>> 16) & 0xffff, n & 0xffff];
    rest = rest.slice(0, rest.length - v4Match[1]!.length).replace(/:$/, "");
  }
  const [headRaw, tailRaw] = rest.split("::");
  const head = headRaw ? headRaw.split(":").filter((g) => g !== "").map((g) => parseInt(g, 16)) : [];
  const tail = tailRaw ? tailRaw.split(":").filter((g) => g !== "").map((g) => parseInt(g, 16)) : [];
  const missing = 8 - head.length - tail.length - v4Groups.length;
  const zeros = rest.includes("::") ? Array(Math.max(missing, 0)).fill(0) : [];
  return [...head, ...zeros, ...tail, ...v4Groups];
}

export function isPublicIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPublicIpv4(ip);
  if (version === 6) {
    const g = expandIpv6(ip);
    if (g.length !== 8 || g.some((n) => Number.isNaN(n))) return false; // fail closed
    // IPv4-mapped (::ffff:a.b.c.d): judge the embedded IPv4 address.
    if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) {
      const embedded = `${(g[6]! >>> 8) & 0xff}.${g[6]! & 0xff}.${(g[7]! >>> 8) & 0xff}.${g[7]! & 0xff}`;
      return isPublicIpv4(embedded);
    }
    if (g.every((n) => n === 0)) return false; // :: unspecified
    if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return false; // ::1 loopback
    if ((g[0]! & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
    if ((g[0]! & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
    if ((g[0]! & 0xff00) === 0xff00) return false; // ff00::/8 multicast
    if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // 2001:db8::/32 documentation
    return true;
  }
  return false; // not an IP at all — fail closed
}

export type UrlCheck =
  | { ok: true; url: URL }
  | { ok: false; error: string };

export interface ValidateOptions {
  allowPrivateEndpoints?: boolean;
  resolveFn?: ResolveFn;
}

/**
 * Validate an endpoint URL for SSRF safety. Async because hostnames are
 * resolved and *every* returned address must be public (a name that
 * resolves to a mix of public and private addresses is rejected — the
 * HTTP client might pick either).
 */
export async function validateEndpointUrl(
  raw: string,
  options: ValidateOptions = {},
): Promise<UrlCheck> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "url must be a valid http(s) URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "url must be a valid http(s) URL" };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, error: "url must not contain credentials" };
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    if (!options.allowPrivateEndpoints) {
      return { ok: false, error: "url host must not be localhost or a local-network name" };
    }
    return { ok: true, url };
  }
  if (options.allowPrivateEndpoints) return { ok: true, url };

  if (isIP(hostname) !== 0) {
    return isPublicIp(hostname)
      ? { ok: true, url }
      : { ok: false, error: "url host is a non-public IP address" };
  }

  let addresses: string[];
  try {
    addresses = await (options.resolveFn ?? defaultResolve)(hostname);
  } catch {
    return { ok: false, error: "url host could not be resolved" };
  }
  if (addresses.length === 0) {
    return { ok: false, error: "url host could not be resolved" };
  }
  if (addresses.some((a) => !isPublicIp(a))) {
    return { ok: false, error: "url host resolves to a non-public IP address" };
  }
  return { ok: true, url };
}
