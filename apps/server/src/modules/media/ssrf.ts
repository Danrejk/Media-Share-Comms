import { lookup as dnsLookupPromises } from "node:dns/promises";
import { isIP } from "node:net";
import {
  allowedMediaUrlSchema,
  detectMediaProvider,
  type MediaProvider,
} from "@media-share/shared";

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<readonly DnsLookupAddress[]>;

export interface SafeMediaUrl {
  href: string;
  hostname: string;
  provider: MediaProvider;
  resolvedAddresses: readonly string[];
}

export class SsrfError extends Error {
  readonly code: "INVALID_URL" | "SSRF_BLOCKED";

  constructor(code: "INVALID_URL" | "SSRF_BLOCKED", message: string) {
    super(message);
    this.name = "SsrfError";
    this.code = code;
  }
}

export const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  return dnsLookupPromises(hostname, { all: true, verbatim: true });
};

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }

  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      return null;
    }
    octets.push(value);
  }

  const [a, b, c, d] = octets;
  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined
  ) {
    return null;
  }
  return [a, b, c, d];
}

function isPrivateOrReservedIpv4Octets(
  octets: readonly [number, number, number, number],
): boolean {
  const [a, b, c] = octets;

  // 0.0.0.0/8 - "This network" / unspecified
  if (a === 0) return true;
  // 10.0.0.0/8 - RFC 1918 private
  if (a === 10) return true;
  // 100.64.0.0/10 - RFC 6598 Shared Address Space (CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 - Loopback
  if (a === 127) return true;
  // 169.254.0.0/16 - Link-local & cloud metadata (e.g. 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 - RFC 1918 private
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 - IETF Protocol Assignments
  if (a === 192 && b === 0 && c === 0) return true;
  // 192.0.2.0/24 - TEST-NET-1
  if (a === 192 && b === 0 && c === 2) return true;
  // 192.88.99.0/24 - Deprecated 6to4 relay anycast
  if (a === 192 && b === 88 && c === 99) return true;
  // 192.168.0.0/16 - RFC 1918 private
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 - Benchmark testing
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 198.51.100.0/24 - TEST-NET-2
  if (a === 198 && b === 51 && c === 100) return true;
  // 203.0.113.0/24 - TEST-NET-3
  if (a === 203 && b === 0 && c === 113) return true;
  // 224.0.0.0/4 - Multicast & 240.0.0.0/4 - Reserved / Broadcast
  if (a >= 224) return true;

  return false;
}

function parseIpv6Groups(ip: string): number[] | null {
  let working = ip.toLowerCase();

  // Handle embedded IPv4 dotted-quad suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const ipv4Part = working.slice(lastColon + 1);
    const octets = parseIpv4Octets(ipv4Part);
    if (!octets) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSegment = (segment: string): number[] | null => {
    if (segment === "") {
      return [];
    }
    const parts = segment.split(":");
    const values: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) {
        return null;
      }
      values.push(Number.parseInt(part, 16));
    }
    return values;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegment(doubleColonParts[0] ?? "");
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSegment(doubleColonParts[0] ?? "");
  const right = parseSegment(doubleColonParts[1] ?? "");
  if (!left || !right) {
    return null;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateOrReservedIpv6Groups(groups: readonly number[]): boolean {
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;

  const isZeroPrefix5 =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;

  // ::/128 (unspecified) and ::1/128 (loopback) and deprecated ::/96 IPv4-compatible
  if (isZeroPrefix5 && g5 === 0) {
    return true;
  }

  // ::ffff:0:0/96 - IPv4-mapped IPv6 (always reject to prevent SSRF bypasses)
  if (isZeroPrefix5 && g5 === 0xffff) {
    return true;
  }

  // ::ffff:0:0:0/96 - IPv4-translated IPv6
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0xffff &&
    g5 === 0
  ) {
    return true;
  }

  // 64:ff9b::/96 (NAT64 well-known prefix) — check embedded IPv4
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0
  ) {
    const embeddedV4: [number, number, number, number] = [
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    ];
    return isPrivateOrReservedIpv4Octets(embeddedV4);
  }

  // 64:ff9b:1::/48 - Local-use NAT64
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return true;
  }

  // 100::/64 - Discard-only address block (RFC 6666)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return true;
  }

  // 2001:db8::/32 - Documentation
  if (g0 === 0x2001 && g1 === 0x0db8) {
    return true;
  }

  // 2001:10::/28 and 2001:20::/28 - ORCHID / ORCHIDv2
  if (g0 === 0x2001 && ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) {
    return true;
  }

  // 2002::/16 - 6to4 (check embedded IPv4)
  if (g0 === 0x2002) {
    const embeddedV4: [number, number, number, number] = [
      (g1 >> 8) & 0xff,
      g1 & 0xff,
      (g2 >> 8) & 0xff,
      g2 & 0xff,
    ];
    return isPrivateOrReservedIpv4Octets(embeddedV4);
  }

  // fc00::/7 - Unique Local Addresses (fc00:: - fdff::)
  if ((g0 & 0xfe00) === 0xfc00) {
    return true;
  }

  // fe80::/10 - Link-local unicast
  if ((g0 & 0xffc0) === 0xfe80) {
    return true;
  }

  // fec0::/10 - Deprecated site-local
  if ((g0 & 0xffc0) === 0xfec0) {
    return true;
  }

  // ff00::/8 - Multicast
  if ((g0 & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

/**
 * Returns true if the given IPv4 or IPv6 address belongs to any private,
 * loopback, link-local, CGNAT, multicast, reserved, or IPv4-mapped IPv6 range
 * (or if the address cannot be parsed as a valid IP).
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().split("%")[0]?.trim() ?? "";
  const ipVersion = isIP(cleaned);

  if (ipVersion === 4) {
    const octets = parseIpv4Octets(cleaned);
    return octets === null ? true : isPrivateOrReservedIpv4Octets(octets);
  }

  if (ipVersion === 6) {
    const groups = parseIpv6Groups(cleaned);
    return groups === null ? true : isPrivateOrReservedIpv6Groups(groups);
  }

  // Fail closed on unparseable IP addresses
  return true;
}

/**
 * Strictly validates that an external media URL is safe against SSRF:
 * 1. Matches `allowedMediaUrlSchema` (allowlisted providers only).
 * 2. Enforces HTTPS strictly (`https:` only; rejects `http:`, `file:`, etc.).
 * 3. Rejects credentials, explicit ports, `localhost`, and IP literals.
 * 4. Resolves DNS records (`dns.lookup(..., { all: true })`) and rejects if ANY
 *    returned IPv4 or IPv6 address falls in a private/loopback/reserved range.
 */
export async function assertSafeMediaUrl(
  rawUrl: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup,
): Promise<SafeMediaUrl> {
  if (typeof rawUrl !== "string" || rawUrl.includes("\0")) {
    throw new SsrfError("INVALID_URL", "Invalid media URL");
  }

  const trimmed = rawUrl.trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    throw new SsrfError("INVALID_URL", "URL is malformed");
  }

  if (parsedUrl.protocol !== "https:") {
    throw new SsrfError(
      "SSRF_BLOCKED",
      "Only HTTPS URLs from supported media providers are permitted",
    );
  }

  if (parsedUrl.username !== "" || parsedUrl.password !== "") {
    throw new SsrfError(
      "SSRF_BLOCKED",
      "URLs with embedded credentials are not permitted",
    );
  }

  if (parsedUrl.port !== "") {
    throw new SsrfError(
      "SSRF_BLOCKED",
      "URLs with explicit custom ports are not permitted",
    );
  }

  const normalizedHost = parsedUrl.hostname
    .toLowerCase()
    .replace(/\.+$/, "")
    .replace(/^\[|\]$/g, "");

  if (
    !normalizedHost ||
    normalizedHost === "localhost" ||
    normalizedHost.endsWith(".localhost") ||
    normalizedHost.includes("..") ||
    isIP(normalizedHost) !== 0
  ) {
    throw new SsrfError(
      "SSRF_BLOCKED",
      "Localhost and direct IP URLs are not permitted",
    );
  }

  const schemaResult = allowedMediaUrlSchema.safeParse(trimmed);
  if (!schemaResult.success) {
    throw new SsrfError(
      "SSRF_BLOCKED",
      "URL host is not in the supported media provider allowlist",
    );
  }

  const provider = detectMediaProvider(parsedUrl.href);
  if (!provider) {
    throw new SsrfError(
      "SSRF_BLOCKED",
      "URL host is not in the supported media provider allowlist",
    );
  }

  let records: readonly DnsLookupAddress[];
  try {
    records = await dnsLookup(normalizedHost);
  } catch {
    throw new SsrfError(
      "SSRF_BLOCKED",
      "Unable to resolve media provider hostname",
    );
  }

  if (records.length === 0) {
    throw new SsrfError(
      "SSRF_BLOCKED",
      "Media provider hostname resolved to no addresses",
    );
  }

  const resolvedAddresses: string[] = [];
  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new SsrfError(
        "SSRF_BLOCKED",
        "Resolved media host address is in a blocked private or reserved range",
      );
    }
    resolvedAddresses.push(record.address);
  }

  return {
    href: parsedUrl.href,
    hostname: normalizedHost,
    provider,
    resolvedAddresses,
  };
}

export const MAX_REDIRECT_HOPS = 5;
export const REDIRECT_HOP_TIMEOUT_MS = 8_000;

export interface RedirectProbeResponse {
  status: number;
  location: string | null;
}

export type RedirectFetchFn = (
  url: string,
  method: "HEAD" | "GET",
  timeoutMs: number,
) => Promise<RedirectProbeResponse>;

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const HEAD_FALLBACK_TO_GET_STATUSES = new Set([400, 403, 405, 501]);

function isRedditHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/\.+$/, "");
    return (
      host === "reddit.com" ||
      host.endsWith(".reddit.com") ||
      host === "redd.it"
    );
  } catch {
    return false;
  }
}

export function isRedditGateRedirectPath(href: string): boolean {
  try {
    const pathname = new URL(href).pathname;
    return /^\/(over18|login|register|account\/login)(\/|$)/i.test(pathname);
  } catch {
    return false;
  }
}

export function isInstagramGateRedirectPath(href: string): boolean {
  try {
    const pathname = new URL(href).pathname;
    return /^\/(accounts\/login|accounts\/emailsignup|challenge)(\/|$)/i.test(
      pathname,
    );
  } catch {
    return false;
  }
}

export const defaultRedirectFetch: RedirectFetchFn = async (
  url,
  method,
  timeoutMs,
) => {
  const attachRange = method === "GET" && !isRedditHost(url);
  const response = await fetch(url, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "user-agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
      accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "en-US,en;q=0.9",
      "sec-fetch-dest": "document",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "none",
      ...(attachRange ? { range: "bytes=0-0" } : {}),
    },
  });
  // Immediately release any unread response body so we never buffer remote media here.
  await response.body?.cancel().catch(() => undefined);
  return {
    status: response.status,
    location: response.headers.get("location"),
  };
};

export interface ResolveSafeRedirectsOptions {
  dnsLookup?: DnsLookupFn;
  fetchFn?: RedirectFetchFn;
  maxHops?: number;
  hopTimeoutMs?: number;
  initialSafe?: SafeMediaUrl;
}

/**
 * Resolves HTTP 3xx redirects (e.g. `vm.tiktok.com`, `vt.tiktok.com`, `fb.watch`,
 * `redd.it`, `v.redd.it`, `facebook.com/share/r/...`, `instagr.am`, `instagram.com/share/...`) safely on the server:
 * - Validates the initial URL AND every redirect target with `assertSafeMediaUrl`
 *   (strict HTTPS, allowlisted provider domain, DNS private-IP rejection).
 * - Enforces a strict hop ceiling (`MAX_REDIRECT_HOPS = 5`) and detects loops.
 * - Tolerates non-redirect HTTP responses or transport errors from bot-protected
 *   endpoints after initial SSRF validation, while ALWAYS failing closed on any
 *   unsafe redirect target.
 */
export async function resolveSafeMediaRedirects(
  rawUrl: string,
  options: ResolveSafeRedirectsOptions = {},
): Promise<SafeMediaUrl> {
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const fetchFn = options.fetchFn ?? defaultRedirectFetch;
  const maxHops = options.maxHops ?? MAX_REDIRECT_HOPS;
  const hopTimeoutMs = options.hopTimeoutMs ?? REDIRECT_HOP_TIMEOUT_MS;

  let current =
    options.initialSafe ?? (await assertSafeMediaUrl(rawUrl, dnsLookup));
  const visited = new Set<string>([current.href]);

  for (let hop = 0; hop <= maxHops; hop++) {
    let probe: RedirectProbeResponse;
    try {
      probe = await fetchFn(current.href, "HEAD", hopTimeoutMs);
      if (HEAD_FALLBACK_TO_GET_STATUSES.has(probe.status)) {
        probe = await fetchFn(current.href, "GET", hopTimeoutMs);
      }
    } catch (err) {
      if (err instanceof SsrfError) {
        throw err;
      }
      // Network/timeout on an already-validated allowlisted HTTPS URL: return last verified hop.
      return current;
    }

    if (probe.status === 429) {
      return current;
    }

    if (!REDIRECT_STATUS_CODES.has(probe.status) || !probe.location) {
      return current;
    }

    if (hop === maxHops) {
      throw new SsrfError(
        "SSRF_BLOCKED",
        `Media URL exceeded maximum redirect limit (${maxHops} hops)`,
      );
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(probe.location.trim(), current.href);
    } catch {
      throw new SsrfError(
        "SSRF_BLOCKED",
        "Media redirect returned a malformed Location header",
      );
    }

    const validatedNext = await assertSafeMediaUrl(nextUrl.href, dnsLookup);
    if (
      (current.provider === "reddit" &&
        isRedditGateRedirectPath(validatedNext.href)) ||
      (current.provider === "instagram" &&
        isInstagramGateRedirectPath(validatedNext.href))
    ) {
      return current;
    }

    if (visited.has(validatedNext.href)) {
      throw new SsrfError("SSRF_BLOCKED", "Media URL redirect loop detected");
    }
    visited.add(validatedNext.href);
    current = validatedNext;
  }

  return current;
}

function parseDurationToken(raw: string): number | null {
  const token = raw.trim().toLowerCase();
  if (!token) {
    return null;
  }

  if (/^\d+(?:\.\d+)?s?$/.test(token)) {
    const num = Number.parseFloat(token.replace(/s$/, ""));
    return Number.isFinite(num) && num >= 0 ? num : null;
  }

  const hmsMatch = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s?)?$/.exec(token);
  if (!hmsMatch) {
    return null;
  }

  const [, hStr, mStr, sStr] = hmsMatch;
  if (!hStr && !mStr && !sStr) {
    return null;
  }

  const hours = hStr ? Number.parseInt(hStr, 10) : 0;
  const minutes = mStr ? Number.parseInt(mStr, 10) : 0;
  const seconds = sStr ? Number.parseFloat(sStr) : 0;
  const total = hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) && total >= 0 ? total : null;
}

/**
 * Extracts a start timestamp in seconds from common media URL query/hash params
 * such as `?t=90`, `?t=12.5`, `?t=1m30s`, `?start=45`, or `#t=30s`.
 */
export function parseTimestampSecFromUrl(rawUrl: string): number {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return 0;
  }

  const candidates = [
    parsed.searchParams.get("t"),
    parsed.searchParams.get("start"),
    parsed.searchParams.get("time_continue"),
  ];

  if (parsed.hash) {
    const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
    candidates.push(hashParams.get("t"));
  }

  for (const candidate of candidates) {
    if (candidate !== null) {
      const value = parseDurationToken(candidate);
      if (value !== null) {
        return Number(value.toFixed(3));
      }
    }
  }

  return 0;
}
