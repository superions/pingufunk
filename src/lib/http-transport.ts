import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns/promises";
import net from "node:net";
import { Agent, type Dispatcher } from "undici";
import { isVitestRuntime } from "./env";
import {
  assertValidTargetUrlForPolicy,
  BlockedTargetError,
  getHostLookupImplementationForTests,
  isLoopbackTestHttpUrl,
  normalizeTargetHostname,
  validateResolvedAddresses,
  type HostLookupFn,
  type NetworkPolicy,
} from "./ip-safety";
import { createProcessSingleton } from "./process-singleton";

export type { NetworkPolicy };

export interface HttpTransportOptions {
  /**
   * - `"public"` (default): blocks all private, loopback, link-local, and internal targets.
   * - `"lan-no-metadata"`: allows Homelab RFC-1918/Docker/loopback targets (Arr, LAN webhooks),
   *   but strictly blocks link-local cloud-metadata addresses (`169.254.0.0/16`, `fe80::/10`).
   */
  networkPolicy?: NetworkPolicy;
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
  if (!isVitestRuntime()) return false;
  return !isNativeNodeFetch(fetchFn);
}

/**
 * Unified SSRF-safe, DNS-pinned outbound HTTP fetch.
 *
 * 1. Validates URL syntax, protocol, credentials, and IP literals statically before any network I/O.
 * 2. Resolves hostname DNS exactly once and validates every returned address against `networkPolicy`.
 * 3. Pins the validated IP addresses into the Undici `Agent`'s `connect.lookup` so the TCP/TLS
 *    connection dials the exact validated IP with zero second DNS lookup (closes DNS-rebinding TOCTOU).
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
