import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns/promises";
import net from "node:net";
import { Agent, ProxyAgent, type Dispatcher } from "undici";
import { isLinkLocalMetadataLiteral } from "./arr-base-url";
import { CredentialConfigurationError, externalCredential } from "./credential-settings";
import { isVitestRuntime } from "./env";
import { PingufunkError } from "./errors";
import {
  assertValidTargetUrlForPolicy,
  BlockedTargetError,
  getHostLookupImplementationForTests,
  isLoopbackTestHttpUrl,
  isMediaQaContainerHarness,
  normalizeTargetHostname,
  validateResolvedAddresses,
  type HostLookupFn,
  type NetworkPolicy,
} from "./ip-safety";
import { registerRuntimeSecret } from "./logger";
import { createProcessSingleton } from "./process-singleton";

export type { NetworkPolicy };

export type ProxyScope = "orf" | "srf" | "youtube" | "hls" | "default";

export const PROXY_SCOPE_ENV = {
  orf: "PINGUFUNK_PROXY_ORF_URL",
  srf: "PINGUFUNK_PROXY_SRF_URL",
  youtube: "PINGUFUNK_PROXY_YOUTUBE_URL",
} as const;

const MAX_PROXY_URL_LENGTH = 2048;
const MAX_CACHED_PROXY_AGENTS = 8;

export class ProxyConfigurationError extends PingufunkError {
  constructor(message = "Unsupported proxy configuration") {
    super(message, {
      code: "PROXY_CONFIG_ERROR",
      httpStatus: 503,
      safeMessage: message,
    });
  }
}

export interface HttpTransportOptions {
  /**
   * - `"public"` (default): blocks all private, loopback, link-local, and internal targets.
   * - `"lan-no-metadata"`: allows Homelab RFC-1918/Docker/loopback targets (Arr, LAN webhooks),
   *   but strictly blocks link-local cloud-metadata addresses (`169.254.0.0/16`, `fe80::/10`).
   */
  networkPolicy?: NetworkPolicy;
  /** Optional proxy routing scope; omitting it always connects directly. */
  proxyScope?: ProxyScope;
  /** Optional DNS lookup override for deterministic unit/integration testing. */
  lookupHost?: HostLookupFn;
  /** Optional fetch implementation override for unit/integration tests. */
  fetchImpl?: typeof globalThis.fetch;
}

interface PinnedLookupContext {
  hostname: string;
  records: Array<{ address: string; family: number }>;
  policy: NetworkPolicy;
}

interface UndiciLookupOptions {
  family?: number | "IPv4" | "IPv6";
  all?: boolean;
}

type UndiciLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | Array<{ address: string; family: number }>,
  family?: number
) => void;

type UndiciRequestInit = RequestInit & { dispatcher?: Dispatcher };

const pinnedLookupStorage = createProcessSingleton(
  "httpTransport.pinnedLookupStorage",
  () => new AsyncLocalStorage<PinnedLookupContext>()
);

function registerProxySecrets(raw: string, parsed: URL): void {
  registerRuntimeSecret(raw);
  if (!parsed.username && !parsed.password) return;
  let decodedUser = parsed.username;
  let decodedPass = parsed.password;
  try {
    decodedUser = decodeURIComponent(parsed.username);
    decodedPass = decodeURIComponent(parsed.password);
  } catch {
    /* Fall back to raw userinfo tokens if percent-decoding fails. */
  }
  if (parsed.password) registerRuntimeSecret(parsed.password);
  if (decodedPass) registerRuntimeSecret(decodedPass);
  const basicToken = Buffer.from(`${decodedUser}:${decodedPass}`, "utf8").toString("base64");
  registerRuntimeSecret(basicToken);
  registerRuntimeSecret(`Basic ${basicToken}`);
}

/**
 * Validate an HTTP(S) proxy URL (with optional `user:pass@` Basic auth) for Undici `ProxyAgent`
 * and `yt-dlp`. Rejects `socks4/socks5(h)` schemes (unsupported by Undici), control characters,
 * non-root paths/queries, and cloud-metadata link-local proxy hosts.
 */
export function parseValidatedProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PROXY_URL_LENGTH || /[\r\n\0\s]/.test(trimmed)) {
    throw new ProxyConfigurationError("Unsupported proxy configuration");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ProxyConfigurationError("Unsupported proxy configuration");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProxyConfigurationError(
      "Unsupported proxy protocol: only http:// and https:// proxies are supported"
    );
  }
  if (
    !parsed.hostname ||
    isLinkLocalMetadataLiteral(parsed.hostname) ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search ||
    parsed.hash
  ) {
    throw new ProxyConfigurationError("Unsupported proxy configuration");
  }
  registerProxySecrets(trimmed, parsed);
  return trimmed;
}

/**
 * Resolve the effective HTTP(S) proxy URL for a given scope:
 * 1. Scope-specific server secret (`PINGUFUNK_PROXY_{ORF,SRF,YOUTUBE}_URL(_FILE)`),
 * 2. Global fallback (`PINGUFUNK_STREAMING_PROXY_URL(_FILE)`),
 * 3. Optional caller-supplied legacy DB fallback (`download.proxyUrl`).
 * Returns `null` when unconfigured (direct connection). Misconfigured or unsupported proxies fail closed.
 */
export async function resolveProxyForScope(
  scope: ProxyScope,
  options?: { legacyFallback?: () => Promise<string | null> }
): Promise<string | null> {
  if (scope === "orf" || scope === "srf" || scope === "youtube") {
    const specific = await externalCredential(PROXY_SCOPE_ENV[scope]);
    if (specific.configured && specific.value) {
      return parseValidatedProxyUrl(specific.value);
    }
  }

  const globalProxy = await externalCredential("PINGUFUNK_STREAMING_PROXY_URL");
  if (globalProxy.configured && globalProxy.value) {
    return parseValidatedProxyUrl(globalProxy.value);
  }

  if (options?.legacyFallback) {
    const legacy = await options.legacyFallback();
    if (legacy && legacy.trim()) {
      return parseValidatedProxyUrl(legacy);
    }
  }

  return null;
}

/** Inspect configured per-sender proxy secrets (`orf`, `srf`, `youtube`) without leaking values. */
export async function getPerSenderProxyStatuses(): Promise<
  Record<keyof typeof PROXY_SCOPE_ENV, "present" | "missing" | "invalid">
> {
  const entries = await Promise.all(
    (Object.entries(PROXY_SCOPE_ENV) as Array<[keyof typeof PROXY_SCOPE_ENV, string]>).map(
      async ([scope, envName]) => {
        try {
          const cred = await externalCredential(envName);
          if (!cred.configured || !cred.value) return [scope, "missing"] as const;
          parseValidatedProxyUrl(cred.value);
          return [scope, "present"] as const;
        } catch (error) {
          if (
            error instanceof CredentialConfigurationError ||
            error instanceof ProxyConfigurationError
          ) {
            return [scope, "invalid"] as const;
          }
          throw error;
        }
      }
    )
  );
  return Object.fromEntries(entries) as Record<
    keyof typeof PROXY_SCOPE_ENV,
    "present" | "missing" | "invalid"
  >;
}

function hostMatchesDomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

/**
 * Infer a sender-specific proxy scope from a media/subtitle/stream URL.
 * Returns `undefined` for ARD, ZDF, ARTE, and generic URLs so they stay direct by default.
 */
export function inferMediaProxyScope(rawUrl: string): ProxyScope | undefined {
  if (!rawUrl) return undefined;
  if (rawUrl.startsWith("srgssr:")) return "srf";
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase().replace(/\.+$/, "");
    if (hostMatchesDomain(hostname, "orf.at") || hostMatchesDomain(hostname, "apa.at")) {
      return "orf";
    }
    if (
      hostMatchesDomain(hostname, "srf.ch") ||
      hostMatchesDomain(hostname, "srgssr.ch") ||
      hostMatchesDomain(hostname, "rts.ch") ||
      hostMatchesDomain(hostname, "rsi.ch") ||
      hostMatchesDomain(hostname, "rtr.ch")
    ) {
      return "srf";
    }
    if (
      hostMatchesDomain(hostname, "youtube.com") ||
      hostname === "youtu.be" ||
      hostMatchesDomain(hostname, "googlevideo.com")
    ) {
      return "youtube";
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function getSharedProxyAgent(proxyUrl: string): ProxyAgent {
  const pool = createProcessSingleton(
    "httpTransport.proxyAgents",
    () => new Map<string, ProxyAgent>()
  );
  const existing = pool.get(proxyUrl);
  if (existing) {
    pool.delete(proxyUrl);
    pool.set(proxyUrl, existing);
    return existing;
  }
  const agent = new ProxyAgent(proxyUrl);
  pool.set(proxyUrl, agent);
  if (pool.size > MAX_CACHED_PROXY_AGENTS) {
    const oldestKey = pool.keys().next().value;
    if (oldestKey) {
      const oldest = pool.get(oldestKey);
      pool.delete(oldestKey);
      void oldest?.close().catch(() => {});
    }
  }
  return agent;
}

function selectRecordsForOptions(
  records: ReadonlyArray<{ address: string; family: number }>,
  options: UndiciLookupOptions | undefined
): Array<{ address: string; family: number }> {
  const family = options?.family === "IPv4" ? 4 : options?.family === "IPv6" ? 6 : options?.family;
  if (family === 4 || family === 6) {
    return records.filter((record) => record.family === family);
  }
  return [...records];
}

function deliverLookupRecords(
  hostname: string,
  records: ReadonlyArray<{ address: string; family: number }>,
  options: UndiciLookupOptions | undefined,
  callback: UndiciLookupCallback
): void {
  const matching = selectRecordsForOptions(records, options);
  if (!matching.length) {
    const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`) as NodeJS.ErrnoException;
    err.code = "ENOTFOUND";
    callback(err, "");
    return;
  }
  if (options?.all) {
    callback(null, matching);
    return;
  }
  callback(null, matching[0].address, matching[0].family);
}

/**
 * Create an Undici `Agent` whose TCP/TLS `connect.lookup` pins every connection to
 * policy-validated IP addresses — eliminating DNS-rebinding TOCTOU between URL validation
 * and socket dial while preserving HTTP `Host` headers and TLS SNI verification.
 */
export function createPinnedHttpAgent(options?: {
  networkPolicy?: NetworkPolicy;
  lookupHost?: HostLookupFn;
  allowLoopbackTest?: boolean;
}): Agent {
  const policy: NetworkPolicy = options?.networkPolicy ?? "public";
  const fixedLookup = options?.lookupHost;
  const allowLoopbackTest = Boolean(options?.allowLoopbackTest);

  return new Agent({
    connect: {
      lookup(hostname: string, lookupOptions: UndiciLookupOptions, callback: UndiciLookupCallback) {
        const normalizedHost = normalizeTargetHostname(hostname);

        // Fast path: reuse the exact validated records already resolved by `safeFetch`
        // for this request — guaranteeing zero second DNS lookups for the connection.
        const pinned = pinnedLookupStorage.getStore();
        if (pinned && !fixedLookup) {
          if (pinned.hostname !== normalizedHost) {
            callback(new BlockedTargetError("Pinned transport rejected unexpected host"), "");
            return;
          }
          deliverLookupRecords(normalizedHost, pinned.records, lookupOptions, callback);
          return;
        }

        // Fallback path (standalone Agent usage or pool reconnect outside ALS context):
        // resolve once and enforce the full policy before returning any IP to Undici.
        const lookup =
          fixedLookup ??
          getHostLookupImplementationForTests() ??
          ((host: string) => dns.lookup(host, { all: true }));

        void (async () => {
          try {
            const resolved = await lookup(normalizedHost);
            const validated = validateResolvedAddresses(normalizedHost, resolved, policy, {
              allowLoopbackTest:
                allowLoopbackTest ||
                (policy === "public" && isVitestRuntime() && normalizedHost === "localhost"),
            });
            queueMicrotask(() => {
              deliverLookupRecords(normalizedHost, validated, lookupOptions, callback);
            });
          } catch (error: unknown) {
            const err =
              error instanceof Error ? (error as NodeJS.ErrnoException) : new Error(String(error));
            queueMicrotask(() => {
              callback(err, "");
            });
          }
        })();
      },
    },
  });
}

/** Process-wide pooled Undici agents (one per network policy) for keep-alive reuse. */
function getSharedHttpAgent(networkPolicy: NetworkPolicy = "public"): Agent {
  return createProcessSingleton(`httpTransport.agent.${networkPolicy}`, () =>
    createPinnedHttpAgent({ networkPolicy })
  );
}

/** Unwrap a `BlockedTargetError` from Undici's `TypeError("fetch failed", { cause })` wrapper. */
function extractBlockedTargetError(error: unknown): BlockedTargetError | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth++) {
    if (current instanceof BlockedTargetError) return current;
    if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return null;
}

function isNativeNodeFetch(fn: typeof globalThis.fetch): boolean {
  if (typeof fn !== "function") return false;
  const candidate = fn as typeof globalThis.fetch & {
    _isMockFunction?: boolean;
    mock?: unknown;
  };
  if (candidate._isMockFunction || candidate.mock !== undefined) return false;
  if (fn.name !== "fetch") return false;
  const source = Function.prototype.toString.call(fn);
  return source.includes("internal/deps/undici/undici") || source.includes("[native code]");
}

/**
 * Determine whether `fetchFn` is a real Undici fetch vs a test mock/stub.
 * In production this is always false (real Undici fetch is always used).
 * In Vitest, mocked fetches (`vi.stubGlobal("fetch", ...)` or custom `fetchImpl`,
 * even when stubbed before this module is first imported) still undergo full static
 * URL validation and explicit `lookupHost`/test-lookup enforcement without invoking
 * real OS DNS lookups for offline synthetic hostnames like `*.invalid`.
 */
function isMockedFetchImpl(
  fetchFn: typeof globalThis.fetch,
  explicitFetchImpl?: typeof globalThis.fetch
): boolean {
  if (explicitFetchImpl && !isNativeNodeFetch(explicitFetchImpl)) return true;
  if (!isVitestRuntime() && !isMediaQaContainerHarness()) return false;
  return !isNativeNodeFetch(fetchFn);
}

/**
 * Unified SSRF-safe, DNS-pinned, and optionally proxy-routed outbound HTTP fetch.
 *
 * 1. Validates URL syntax, protocol, credentials, and IP literals statically before any network I/O.
 * 2. When `proxyScope` resolves to a validated HTTP(S) proxy URL, routes through a pooled Undici
 *    `ProxyAgent` (supporting authenticated HTTP(S) proxies with full secret redaction).
 * 3. For direct connections, resolves hostname DNS exactly once and pins the validated IP
 *    addresses into the Undici `Agent`'s `connect.lookup` (closes DNS-rebinding TOCTOU).
 * 4. Enforces `redirect: "error"` (or explicit `"manual"` when requested — never `"follow"`).
 */
export async function safeFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: HttpTransportOptions = {}
): Promise<Response> {
  const networkPolicy: NetworkPolicy = options.networkPolicy ?? "public";
  const parsedUrl = assertValidTargetUrlForPolicy(rawUrl, networkPolicy);
  const redirectMode: "error" | "manual" = init.redirect === "manual" ? "manual" : "error";
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const mocked = isMockedFetchImpl(fetchFn, options.fetchImpl);

  const proxyUrl = options.proxyScope ? await resolveProxyForScope(options.proxyScope) : null;

  if (proxyUrl) {
    if (mocked) {
      return fetchFn(rawUrl, { ...init, redirect: redirectMode });
    }
    const proxiedInit: UndiciRequestInit = {
      ...init,
      redirect: redirectMode,
      dispatcher: getSharedProxyAgent(proxyUrl),
    };
    return fetchFn(rawUrl, proxiedInit);
  }

  const hostname = normalizeTargetHostname(parsedUrl.hostname);
  const isIpLiteral = net.isIP(hostname) !== 0;
  const allowLoopbackTest = networkPolicy === "public" && isLoopbackTestHttpUrl(parsedUrl);
  const explicitLookup = options.lookupHost ?? getHostLookupImplementationForTests();

  let pinnedRecords: Array<{ address: string; family: number }> | null = null;
  if (!isIpLiteral) {
    if (explicitLookup) {
      const resolved = await explicitLookup(hostname);
      pinnedRecords = validateResolvedAddresses(hostname, resolved, networkPolicy, {
        allowLoopbackTest,
      });
    } else if (!mocked) {
      const resolved = await dns.lookup(hostname, { all: true });
      pinnedRecords = validateResolvedAddresses(hostname, resolved, networkPolicy, {
        allowLoopbackTest,
      });
    }
  }

  if (mocked) {
    return fetchFn(rawUrl, { ...init, redirect: redirectMode });
  }

  const requestInit: UndiciRequestInit = {
    ...init,
    redirect: redirectMode,
    dispatcher: getSharedHttpAgent(networkPolicy),
  };

  try {
    if (pinnedRecords) {
      return await pinnedLookupStorage.run(
        { hostname, records: pinnedRecords, policy: networkPolicy },
        () => fetchFn(rawUrl, requestInit)
      );
    }
    return await fetchFn(rawUrl, requestInit);
  } catch (error) {
    const blocked = extractBlockedTargetError(error);
    if (blocked) throw blocked;
    throw error;
  }
}
