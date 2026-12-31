import dns from "node:dns/promises";
import net from "node:net";
import { isVitestRuntime } from "./env";

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast/reserved
  return false;
}

/** Expand an IPv6 address (including embedded IPv4 tail) into 8 16-bit hextets. */
function expandIpv6Hextets(ip: string): number[] | null {
  const withoutZone = ip.toLowerCase().split("%")[0];
  if (!withoutZone) return null;
  let work = withoutZone;
  const lastColon = work.lastIndexOf(":");
  if (lastColon !== -1 && work.slice(lastColon + 1).includes(".")) {
    const v4 = work.slice(lastColon + 1);
    if (!net.isIPv4(v4)) return null;
    const octets = v4.split(".").map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const full = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  const hextets: number[] = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(parseInt(part, 16));
  }
  return hextets;
}

function isPrivateIpv6(ip: string): boolean {
  const h = expandIpv6Hextets(ip);
  if (!h) return true;
  // Unspecified (::) or loopback (::1)
  if (
    h[0] === 0 &&
    h[1] === 0 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0 &&
    h[6] === 0
  ) {
    if (h[7] === 0 || h[7] === 1) return true;
  }
  // IPv4-mapped (::ffff:0:0/96) or NAT64 (64:ff9b::/96)
  const isV4Mapped =
    h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
  const isNat64 =
    h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  if (isV4Mapped || isNat64) {
    const v4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
    return isPrivateIpv4(v4);
  }
  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // 100::/64 discard
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  return false;
}

export function isPrivateOrLoopbackIp(address: string): boolean {
  const kind = net.isIP(address);
  if (kind === 4) return isPrivateIpv4(address);
  if (kind === 6) return isPrivateIpv6(address);
  return true;
}

export type NetworkPolicy = "public" | "lan-no-metadata";

/**
 * Thrown when an outbound HTTP target violates the active SSRF network policy
 * (either statically or after DNS resolution). Callers must treat this error
 * as non-retryable and fail closed immediately.
 */
export class BlockedTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedTargetError";
  }
}

/** Return true for IPv4/IPv6 link-local cloud-metadata ranges (`169.254.0.0/16`, `fe80::/10`). */
export function isLinkLocalMetadataIp(address: string): boolean {
  const kind = net.isIP(address);
  if (kind === 4) {
    const parts = address.split(".").map(Number);
    return parts.length === 4 && parts[0] === 169 && parts[1] === 254;
  }
  if (kind === 6) {
    const h = expandIpv6Hextets(address);
    if (!h) return true;
    const isV4Mapped =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
    const isNat64 =
      h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    if (isV4Mapped || isNat64) {
      const a = (h[6] >> 8) & 0xff;
      const b = h[6] & 0xff;
      return a === 169 && b === 254;
    }
    return (h[0] & 0xffc0) === 0xfe80;
  }
  return false;
}

/**
 * Return true if a URL hostname is localhost, single-label/internal (e.g. `.local`, `.internal`),
 * or a private/loopback/link-local IP literal.
 */
export function isPrivateOrLoopbackHostname(rawHostname: string): boolean {
  const hostname = rawHostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!hostname) return true;
  if (net.isIP(hostname) !== 0) return isPrivateOrLoopbackIp(hostname);
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".home.arpa") ||
    !hostname.includes(".")
  ) {
    return true;
  }
  return false;
}

/**
 * Match the exact `--network none` container media-QA harness (`scripts/media-container-provider.mjs`)
 * so disposable QA smoke containers can serve `/pingufunk-media-qa/*` without opening production.
 */
export function isMediaQaContainerHarness(): boolean {
  const owner = process.env.PINGUFUNK_MEDIA_QA_OWNER;
  if (!/^\d+-\d+$/.test(owner ?? "")) return false;
  const rawDb = process.env.DATABASE_URL ?? "";
  try {
    const db = new URL(rawDb);
    return (
      (db.protocol === "file:" && db.pathname === "/qa/database.sqlite") ||
      (db.protocol === "postgresql:" &&
        db.hostname === `pingufunk-media-pg-${owner}` &&
        db.pathname === "/pingufunk_media_qa" &&
        db.username === "pingufunk_media_qa")
    );
  } catch {
    return false;
  }
}

/**
 * Allow loopback HTTP strictly inside explicit Vitest suites or the disposable `--network none`
 * container media-QA harness. Never active in normal production or development runtimes.
 */
export function isLoopbackTestHttpUrl(url: URL): boolean {
  if (url.protocol !== "http:" || url.username !== "" || url.password !== "") return false;
  if (isVitestRuntime()) {
    return url.hostname === "127.0.0.1" || url.hostname === "localhost";
  }
  return (
    isMediaQaContainerHarness() &&
    url.hostname === "127.0.0.1" &&
    url.port === "6767" &&
    url.pathname.startsWith("/pingufunk-media-qa/")
  );
}

/**
 * Static SSRF guard for download/release URLs at NZB parse, enqueue, and transport boundaries.
 * Accepts only credential-free HTTP(S) URLs targeting public hostnames/IPs (plus scoped test loopback).
 */
export function isSafeDownloadUrl(rawUrl: string): boolean {
  if (!rawUrl || /[\u0000-\u001f\u007f\s]/.test(rawUrl)) return false;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  if (isLoopbackTestHttpUrl(url)) return true;
  return !isPrivateOrLoopbackHostname(url.hostname);
}

export type HostLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

let testHostLookup: HostLookupFn | null = null;

/** Test-only hook for deterministic DNS-rebinding & SSRF verification without external DNS. */
export function setHostLookupImplementationForTests(fn: HostLookupFn | null): void {
  testHostLookup = isVitestRuntime() ? fn : null;
}

/** Return the active Vitest DNS lookup override, or null in non-test runtimes. */
export function getHostLookupImplementationForTests(): HostLookupFn | null {
  return isVitestRuntime() ? testHostLookup : null;
}

export function normalizeTargetHostname(rawHostname: string): string {
  return rawHostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
}

/**
 * Static URL & IP-literal validation before any DNS lookup or socket connection.
 * Throws `BlockedTargetError` on policy violation.
 */
export function assertValidTargetUrlForPolicy(rawUrl: string, policy: NetworkPolicy): URL {
  if (policy === "public") {
    if (!isSafeDownloadUrl(rawUrl)) {
      throw new BlockedTargetError("Blocked unsafe public target");
    }
    const url = new URL(rawUrl);
    if (isLoopbackTestHttpUrl(url)) {
      return url;
    }
    const hostname = normalizeTargetHostname(url.hostname);
    if (net.isIP(hostname) !== 0 && isPrivateOrLoopbackIp(hostname)) {
      throw new BlockedTargetError("Blocked private or loopback target IP");
    }
    return url;
  }

  // `lan-no-metadata`: allows RFC-1918 / Docker / loopback Homelab hosts,
  // but strictly blocks non-HTTP(S), embedded credentials, and link-local metadata literals.
  if (!rawUrl || /[\u0000-\u001f\u007f\s]/.test(rawUrl)) {
    throw new BlockedTargetError("Blocked unsafe target URL");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new BlockedTargetError("Blocked invalid target URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedTargetError("Blocked unsupported target protocol");
  }
  if (url.username !== "" || url.password !== "") {
    throw new BlockedTargetError("Blocked target URL with embedded credentials");
  }
  const hostname = normalizeTargetHostname(url.hostname);
  if (!hostname) {
    throw new BlockedTargetError("Blocked empty target host");
  }
  if (net.isIP(hostname) !== 0 && isLinkLocalMetadataIp(hostname)) {
    throw new BlockedTargetError("Blocked link-local metadata target IP");
  }
  return url;
}

/**
 * Verify every DNS-resolved IP record against the active `NetworkPolicy`.
 * Rejects the entire lookup if any single address violates the policy (prevents
 * mixed public+private DNS rebinding answers from slipping through).
 */
export function validateResolvedAddresses(
  hostname: string,
  records: ReadonlyArray<{ address: string; family: number }>,
  policy: NetworkPolicy,
  options?: { allowLoopbackTest?: boolean }
): Array<{ address: string; family: number }> {
  if (!records.length) {
    throw new BlockedTargetError(
      policy === "public"
        ? "Could not resolve public target host"
        : `Could not resolve target host: ${hostname}`
    );
  }
  const normalizedHost = normalizeTargetHostname(hostname);
  const allowLoopback =
    Boolean(options?.allowLoopbackTest) && isVitestRuntime() && normalizedHost === "localhost";

  const validated: Array<{ address: string; family: number }> = [];
  for (const record of records) {
    const family =
      record.family === 4 || record.family === 6
        ? record.family
        : net.isIP(record.address) === 6
          ? 6
          : 4;
    if (policy === "public") {
      if (!allowLoopback && isPrivateOrLoopbackIp(record.address)) {
        throw new BlockedTargetError("Blocked private or loopback target");
      }
    } else if (isLinkLocalMetadataIp(record.address)) {
      throw new BlockedTargetError("Blocked link-local metadata target");
    }
    validated.push({ address: record.address, family });
  }
  return validated;
}

/**
 * Shared runtime DNS-rebinding & SSRF guard for public outbound media/metadata fetches.
 * Enforces static public-hostname validation and verifies every resolved DNS IP is public
 * (preserving scoped Vitest loopback and `--network none` QA harness allowances).
 */
export async function assertPublicHostnameResolves(
  rawUrl: string,
  options?: { lookupHost?: HostLookupFn }
): Promise<URL> {
  const url = assertValidTargetUrlForPolicy(rawUrl, "public");
  if (isLoopbackTestHttpUrl(url)) {
    return url;
  }
  const hostname = normalizeTargetHostname(url.hostname);
  if (net.isIP(hostname) !== 0) {
    return url;
  }
  if (!options?.lookupHost && isMediaQaContainerHarness()) {
    return url;
  }
  const lookup =
    options?.lookupHost ??
    getHostLookupImplementationForTests() ??
    ((host: string) => dns.lookup(host, { all: true }));
  const resolved = await lookup(hostname);
  validateResolvedAddresses(hostname, resolved, "public");
  return url;
}

/**
 * Guard LAN-capable Arr & webhook endpoints against link-local cloud-metadata targets
 * (`169.254.0.0/16`, `fe80::/10`) without blocking legitimate Homelab RFC-1918 or loopback hosts.
 */
export async function assertNotLinkLocalMetadataTarget(
  rawUrl: string,
  options?: { lookupHost?: HostLookupFn }
): Promise<void> {
  const url = assertValidTargetUrlForPolicy(rawUrl, "lan-no-metadata");
  const hostname = normalizeTargetHostname(url.hostname);
  if (net.isIP(hostname) !== 0) {
    return;
  }
  const lookup =
    options?.lookupHost ??
    getHostLookupImplementationForTests() ??
    ((host: string) => dns.lookup(host, { all: true }));
  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await lookup(hostname);
  } catch {
    // Allow downstream fetch (or offline test stubs) to report DNS reachability errors.
    return;
  }
  validateResolvedAddresses(hostname, resolved, "lan-no-metadata");
}

/**
 * Runtime SSRF + DNS-rebinding guard for outbound media downloads.
 * Validates URL syntax/host statically and resolves DNS to ensure every target IP is public.
 */
export async function assertSafePublicDownloadTarget(
  rawUrl: string,
  options?: { lookupHost?: HostLookupFn }
): Promise<URL> {
  return assertPublicHostnameResolves(rawUrl, options);
}
