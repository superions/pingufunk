import dns from "node:dns/promises";
import net from "node:net";
import { Readable } from "node:stream";
import { logger, describeError } from "@/lib/logger";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { writesEnabled } from "@/lib/write-gate";
import { recordActivity } from "@/lib/activity-log";
import { notifySyncFailure, SYNC_FAILURE_ALERT_THRESHOLD } from "@/lib/notifications";
import { getCatalogueStore } from "./store";
import { parseFilmlisteXzStream, type FilmlisteParseStats } from "./filmliste-parser";
import type { CatalogueStatus, CatalogueStore } from "./types";

export const FILMLISTE_FULL_URL = "https://liste.mediathekview.de/Filmliste-akt.xz";
export const FILMLISTE_DIFF_URL = "https://liste.mediathekview.de/Filmliste-diff.xz";

const FULL_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DIFF_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const SCHEDULER_CHECK_INTERVAL_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 3;
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024; // 256 MiB compressed safety limit
const FETCH_TIMEOUT_MS = 3 * 60 * 1000;

export interface CatalogueSyncRunResult {
  mode: "full" | "diff" | "not_modified" | "skipped";
  itemCount: number;
  upsertedCount?: number;
  durationMs: number;
  stats?: FilmlisteParseStats;
}

export interface CatalogueSyncOptions {
  mode?: "auto" | "full" | "diff";
  store?: CatalogueStore;
  fullUrl?: string;
  diffUrl?: string;
  minDurationSeconds?: number;
  fetchImpl?: typeof globalThis.fetch;
  lookupHost?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  signal?: AbortSignal;
}

type CatalogueSyncedListener = (result: CatalogueSyncRunResult) => void | Promise<void>;
const syncedListeners = new Set<CatalogueSyncedListener>();

export function onCatalogueSynced(listener: CatalogueSyncedListener): () => void {
  syncedListeners.add(listener);
  return () => {
    syncedListeners.delete(listener);
  };
}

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
  // IPv4-mapped (::ffff:0:0/96) or IPv4-translated (::ffff:0:0:0/96) or NAT64 (64:ff9b::/96)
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

async function assertPublicHttpsUrl(
  rawUrl: string,
  lookupHost: (hostname: string) => Promise<Array<{ address: string; family: number }>>
): Promise<URL> {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:") {
    throw new Error(`Blocked non-HTTPS Filmliste URL (${url.protocol})`);
  }
  if (url.username || url.password) {
    throw new Error("Blocked Filmliste URL with embedded credentials");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("Blocked loopback Filmliste host");
  }
  if (net.isIP(hostname)) {
    if (isPrivateOrLoopbackIp(hostname)) {
      throw new Error("Blocked private/loopback Filmliste IP");
    }
    return url;
  }
  const resolved = await lookupHost(hostname);
  if (!resolved.length) {
    throw new Error(`Could not resolve Filmliste host: ${hostname}`);
  }
  for (const record of resolved) {
    if (isPrivateOrLoopbackIp(record.address)) {
      throw new Error(`Blocked private/loopback Filmliste target (${hostname})`);
    }
  }
  return url;
}

/**
 * SSRF-safe HTTPS fetch for Filmliste distribution mirrors.
 * Follows at most 3 HTTPS 301/302/303/307/308 redirects to validated public hosts,
 * blocking HTTP downgrades and loopback/private IP targets.
 */
export async function fetchWithSafeRedirects(
  initialUrl: string,
  headers: Record<string, string>,
  options: {
    fetchImpl?: typeof globalThis.fetch;
    lookupHost?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
    signal?: AbortSignal;
    maxRedirects?: number;
  } = {}
): Promise<Response> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const lookup = options.lookupHost ?? ((hostname: string) => dns.lookup(hostname, { all: true }));
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;

  let currentUrl = (await assertPublicHttpsUrl(initialUrl, lookup)).href;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await fetchFn(currentUrl, {
      method: "GET",
      headers,
      redirect: "manual",
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      if (hop >= maxRedirects) {
        throw new Error(`Exceeded maximum HTTPS redirects (${maxRedirects})`);
      }
      const location = response.headers.get("location");
      if (!location) {
        throw new Error(`Redirect response ${response.status} missing Location header`);
      }
      const nextUrl = new URL(location, currentUrl);
      currentUrl = (await assertPublicHttpsUrl(nextUrl.href, lookup)).href;
      continue;
    }
    return response;
  }
  throw new Error("Redirect resolution failed");
}

async function* boundedResponseStream(
  response: Response,
  maxBytes: number
): AsyncGenerator<Uint8Array> {
  if (!response.body) {
    throw new Error("Empty Filmliste response body");
  }
  const reader = response.body.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Compressed Filmliste exceeded limit (${maxBytes} bytes)`);
      }
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

let inFlightSync: Promise<CatalogueSyncRunResult> | null = null;
let activeSyncCount = 0;
let consecutiveCatalogueFailures = 0;

export function isCatalogueSyncRunning(): boolean {
  return activeSyncCount > 0;
}

/** Reset consecutive catalogue sync failure counter (for isolated tests). */
export function resetCatalogueSyncFailureCounter(): void {
  consecutiveCatalogueFailures = 0;
}

async function resolveMinDurationSeconds(override?: number): Promise<number> {
  if (override !== undefined) return override;
  try {
    return Number(
      configuredSetting(
        "catalogue.minDurationSeconds",
        await getSetting("catalogue.minDurationSeconds")
      )
    );
  } catch {
    return 120;
  }
}

async function runSyncInternal(options: CatalogueSyncOptions): Promise<CatalogueSyncRunResult> {
  const started = Date.now();
  if (!writesEnabled()) {
    return { mode: "skipped", itemCount: 0, durationMs: 0 };
  }
  const store = options.store ?? getCatalogueStore();
  const status = await store.status();

  const now = Date.now();
  const lastFullMs = status.lastFullSyncAt ? Date.parse(status.lastFullSyncAt) : 0;
  const needsFull =
    options.mode === "full" ||
    status.itemCount === 0 ||
    !lastFullMs ||
    now - lastFullMs >= FULL_SYNC_INTERVAL_MS;
  const effectiveMode: "full" | "diff" =
    options.mode === "diff" && status.itemCount > 0 ? "diff" : needsFull ? "full" : "diff";

  const targetUrl =
    effectiveMode === "full"
      ? (options.fullUrl ?? FILMLISTE_FULL_URL)
      : (options.diffUrl ?? FILMLISTE_DIFF_URL);
  const headers: Record<string, string> = {
    "User-Agent": "Pingufunk/1.0 (Local Catalogue Sync)",
    Accept: "application/x-xz, application/octet-stream, */*",
  };
  const prevEtag = effectiveMode === "full" ? status.fullEtag : status.diffEtag;
  const prevLastModified =
    effectiveMode === "full" ? status.fullLastModified : status.diffLastModified;
  if (effectiveMode === "diff" || options.mode !== "full") {
    if (prevEtag) headers["If-None-Match"] = prevEtag;
    if (prevLastModified) headers["If-Modified-Since"] = prevLastModified;
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  timeout.unref();

  try {
    const response = await fetchWithSafeRedirects(targetUrl, headers, {
      fetchImpl: options.fetchImpl,
      lookupHost: options.lookupHost,
      signal: controller.signal,
    });

    if (response.status === 304) {
      void response.body?.cancel().catch(() => {});
      await store.touchSyncTimestamp(effectiveMode, new Date()).catch(() => {});
      consecutiveCatalogueFailures = 0;
      const result: CatalogueSyncRunResult = {
        mode: "not_modified",
        itemCount: status.itemCount,
        durationMs: Date.now() - started,
      };
      recordActivity({
        category: "sync",
        type: `catalogue.${effectiveMode}`,
        target: `${status.itemCount} Einträge (304)`,
        durationMs: result.durationMs,
        resultCount: status.itemCount,
        outcome: "ok",
      });
      return result;
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Filmliste mirror returned HTTP ${response.status}`);
    }

    const minDurationSeconds = await resolveMinDurationSeconds(options.minDurationSeconds);
    const stats: FilmlisteParseStats = {
      totalRows: 0,
      acceptedRows: 0,
      skippedShortRows: 0,
      skippedMalformedRows: 0,
    };
    const meta = {
      etag: response.headers.get("etag"),
      lastModified: response.headers.get("last-modified"),
      syncedAt: new Date(),
      error: null,
    };

    const compressed = Readable.from(boundedResponseStream(response, MAX_DOWNLOAD_BYTES));
    const entryStream = parseFilmlisteXzStream(compressed, {
      minDurationSeconds,
      stats,
      signal: controller.signal,
    });

    let result: CatalogueSyncRunResult;
    if (effectiveMode === "full") {
      // Guard against an empty/corrupt mirror payload wiping a populated local catalogue.
      const guardedStream = (async function* () {
        let yielded = 0;
        for await (const entry of entryStream) {
          yielded++;
          yield entry;
        }
        if (yielded === 0 && status.itemCount > 0) {
          throw new Error("Refusing to replace populated catalogue with empty full Filmliste");
        }
      })();
      const replaced = await store.replaceAll(guardedStream, meta);
      result = {
        mode: "full",
        itemCount: replaced.itemCount,
        durationMs: Date.now() - started,
        stats,
      };
    } else {
      const diffed = await store.applyDiff(entryStream, meta);
      result = {
        mode: "diff",
        itemCount: diffed.itemCount,
        upsertedCount: diffed.upsertedCount,
        durationMs: Date.now() - started,
        stats,
      };
    }

    consecutiveCatalogueFailures = 0;
    logger.info("Catalogue", "Local catalogue sync completed", {
      mode: result.mode,
      itemCount: result.itemCount,
      upsertedCount: result.upsertedCount,
      skippedShortRows: stats.skippedShortRows,
      skippedMalformedRows: stats.skippedMalformedRows,
      durationMs: result.durationMs,
    });
    recordActivity({
      category: "sync",
      type: `catalogue.${result.mode}`,
      target: `${result.itemCount} Einträge`,
      durationMs: result.durationMs,
      resultCount: result.itemCount,
      outcome: "ok",
    });

    for (const listener of syncedListeners) {
      try {
        await listener(result);
      } catch (err) {
        logger.warn("Catalogue", "onCatalogueSynced listener failed", { ...describeError(err) });
      }
    }
    return result;
  } catch (error) {
    const details = describeError(error);
    const message = details.message || "Catalogue sync failed";
    logger.warn("Catalogue", "Local catalogue sync failed", {
      mode: effectiveMode,
      ...details,
    });
    await store.recordSyncError(message).catch(() => {});
    consecutiveCatalogueFailures += 1;
    if (consecutiveCatalogueFailures >= SYNC_FAILURE_ALERT_THRESHOLD) {
      void notifySyncFailure({
        source: "catalogue",
        consecutiveFailures: consecutiveCatalogueFailures,
        error: message,
      });
    }
    recordActivity({
      category: "sync",
      type: `catalogue.${effectiveMode}`,
      target: effectiveMode,
      durationMs: Date.now() - started,
      outcome: "error",
      errorCode: message.slice(0, 80),
    });
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

export async function syncLocalCatalogue(
  options: CatalogueSyncOptions = {}
): Promise<CatalogueSyncRunResult> {
  if (inFlightSync && !options.store && !options.fetchImpl) {
    return inFlightSync;
  }
  activeSyncCount++;
  const run = runSyncInternal(options).finally(() => {
    if (inFlightSync === run) inFlightSync = null;
    activeSyncCount = Math.max(0, activeSyncCount - 1);
  });
  if (!options.store && !options.fetchImpl) {
    inFlightSync = run;
  }
  return run;
}

export async function getCatalogueSyncStatus(): Promise<
  CatalogueStatus & { running: boolean; minDurationSeconds: number }
> {
  const [status, minDurationSeconds] = await Promise.all([
    getCatalogueStore().status(),
    resolveMinDurationSeconds(),
  ]);
  return {
    ...status,
    running: activeSyncCount > 0,
    minDurationSeconds,
  };
}

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let initialTimer: ReturnType<typeof setTimeout> | null = null;
let schedulerController: AbortController | null = null;

async function runScheduledTick(): Promise<void> {
  if (!writesEnabled() || activeSyncCount > 0) return;
  try {
    const status = await getCatalogueStore().status();
    const now = Date.now();
    const lastFullMs = status.lastFullSyncAt ? Date.parse(status.lastFullSyncAt) : 0;
    const lastDiffMs = status.lastDiffSyncAt ? Date.parse(status.lastDiffSyncAt) : 0;
    if (status.itemCount === 0 || !lastFullMs || now - lastFullMs >= FULL_SYNC_INTERVAL_MS) {
      await syncLocalCatalogue({ mode: "full", signal: schedulerController?.signal });
    } else if (!lastDiffMs || now - lastDiffMs >= DIFF_SYNC_INTERVAL_MS) {
      await syncLocalCatalogue({ mode: "diff", signal: schedulerController?.signal });
    }
  } catch {
    /* Already logged and recorded in syncLocalCatalogue. */
  }
}

/**
 * Start background daily full + hourly diff catalogue sync.
 * Must only be started inside the booted single-worker runtime; never blocks /api/health?mode=ready.
 */
export function startCatalogueSync(): void {
  if (schedulerTimer || initialTimer) return;
  if (!writesEnabled()) return;
  schedulerController = new AbortController();
  // Defer initial tick briefly so Next.js finishes binding and readiness returns 200 immediately.
  initialTimer = setTimeout(() => {
    initialTimer = null;
    void runScheduledTick();
  }, 5_000);
  initialTimer.unref();
  schedulerTimer = setInterval(() => {
    void runScheduledTick();
  }, SCHEDULER_CHECK_INTERVAL_MS);
  schedulerTimer.unref();
}

export async function stopCatalogueSync(): Promise<void> {
  if (initialTimer) {
    clearTimeout(initialTimer);
    initialTimer = null;
  }
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
  if (schedulerController) {
    schedulerController.abort();
    schedulerController = null;
  }
  if (inFlightSync) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      inFlightSync.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3_000);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
  await getCatalogueStore().close();
}
