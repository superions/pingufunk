import dns from "node:dns/promises";
import net from "node:net";
import { Readable } from "node:stream";
import { pruneExpiredDatabaseCaches } from "@/lib/cache";
import { isPrivateOrLoopbackHostname, isPrivateOrLoopbackIp } from "@/lib/ip-safety";
import { pinnedPublicFetch } from "@/lib/pinned-fetch";
import { logger, describeError } from "@/lib/logger";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { writesEnabled } from "@/lib/write-gate";
import { recordActivity } from "@/lib/activity-log";
import { createProcessSingleton } from "@/lib/process-singleton";
import { notifySyncFailure, SYNC_FAILURE_ALERT_THRESHOLD } from "@/lib/notifications";
import { getCatalogueStore } from "./store";
import { parseFilmlisteXzStream, type FilmlisteParseStats } from "./filmliste-parser";
import type { CatalogueStatus, CatalogueStore } from "./types";

const FILMLISTE_FULL_URL = "https://liste.mediathekview.de/Filmliste-akt.xz";
const FILMLISTE_DIFF_URL = "https://liste.mediathekview.de/Filmliste-diff.xz";

const FULL_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DIFF_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const SCHEDULER_CHECK_INTERVAL_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 3;
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024; // 256 MiB compressed safety limit
/** Upper bound for establishing the HTTP connection & mirror headers (independent of DB ingest). */
const FETCH_TIMEOUT_MS = 3 * 60 * 1000;
/** Per-chunk stream idle timeout while downloading compressed bytes from the mirror. */
const STREAM_IDLE_TIMEOUT_MS = 90 * 1000;
/** Upper bound for full xz decompression + local SQLite/PostgreSQL ingestion on slower hosts. */
const INGEST_TIMEOUT_MS = 15 * 60 * 1000;

export interface CatalogueSyncRunResult {
  mode: "full" | "diff" | "not_modified" | "skipped";
  itemCount: number;
  upsertedCount?: number;
  durationMs: number;
  stats?: FilmlisteParseStats;
}

export interface CatalogueSyncOptions {
  mode?: "auto" | "full" | "diff";
  /** Bypass Conditional-GET (`If-None-Match` / `If-Modified-Since`) for the selected sync mode. */
  force?: boolean;
  store?: CatalogueStore;
  fullUrl?: string;
  diffUrl?: string;
  minDurationSeconds?: number;
  fetchImpl?: typeof globalThis.fetch;
  lookupHost?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  signal?: AbortSignal;
}

type CatalogueSyncedListener = (result: CatalogueSyncRunResult) => void | Promise<void>;

interface CatalogueSyncState {
  syncedListeners: Set<CatalogueSyncedListener>;
  inFlightSync: Promise<CatalogueSyncRunResult> | null;
  activeSyncCount: number;
  consecutiveCatalogueFailures: number;
  schedulerTimer: ReturnType<typeof setInterval> | null;
  initialTimer: ReturnType<typeof setTimeout> | null;
  schedulerController: AbortController | null;
}

/**
 * Process-wide catalogue sync state shared across Next.js server chunks so
 * `instrumentation.ts`, `/api/catalogue/sync`, `/api/system`, and Newznab
 * listeners observe the same in-flight sync, running flag, and post-sync hooks.
 */
function getSyncState(): CatalogueSyncState {
  return createProcessSingleton<CatalogueSyncState>("catalogue.sync", () => ({
    syncedListeners: new Set<CatalogueSyncedListener>(),
    inFlightSync: null,
    activeSyncCount: 0,
    consecutiveCatalogueFailures: 0,
    schedulerTimer: null,
    initialTimer: null,
    schedulerController: null,
  }));
}

export function onCatalogueSynced(listener: CatalogueSyncedListener): () => void {
  const state = getSyncState();
  state.syncedListeners.add(listener);
  return () => {
    state.syncedListeners.delete(listener);
  };
}

function assertHttpsPublicSyntax(rawUrl: string): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:") {
    throw new Error(`Blocked non-HTTPS Filmliste URL (${url.protocol})`);
  }
  if (url.username || url.password) {
    throw new Error("Blocked Filmliste URL with embedded credentials");
  }
  const hostname = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("Blocked loopback Filmliste host");
  }
  if (isPrivateOrLoopbackHostname(url.hostname)) {
    throw new Error("Blocked private/loopback Filmliste host");
  }
  return url;
}

async function assertPublicHttpsUrl(
  rawUrl: string,
  lookupHost: (hostname: string) => Promise<Array<{ address: string; family: number }>>
): Promise<URL> {
  const url = assertHttpsPublicSyntax(rawUrl);
  const hostname = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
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
 * pinning each hop's TCP/TLS socket to verified public IPs and blocking HTTP downgrades.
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
  const customFetch = options.fetchImpl;
  const lookup = options.lookupHost ?? ((hostname: string) => dns.lookup(hostname, { all: true }));
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;

  let currentUrl = customFetch
    ? (await assertPublicHttpsUrl(initialUrl, lookup)).href
    : assertHttpsPublicSyntax(initialUrl).href;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const reqInit: RequestInit = {
      method: "GET",
      headers,
      redirect: "manual",
      ...(options.signal ? { signal: options.signal } : {}),
    };
    const response = customFetch
      ? await customFetch(currentUrl, reqInit)
      : await pinnedPublicFetch(
          currentUrl,
          reqInit,
          options.lookupHost ? { lookupHost: options.lookupHost } : undefined
        );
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
      currentUrl = customFetch
        ? (await assertPublicHttpsUrl(nextUrl.href, lookup)).href
        : assertHttpsPublicSyntax(nextUrl.href).href;
      continue;
    }
    return response;
  }
  throw new Error("Redirect resolution failed");
}

async function* boundedResponseStream(
  response: Response,
  maxBytes: number,
  idleTimeoutMs = STREAM_IDLE_TIMEOUT_MS,
  signal?: AbortSignal
): AsyncGenerator<Uint8Array> {
  if (!response.body) {
    throw new Error("Empty Filmliste response body");
  }
  const reader = response.body.getReader();
  let total = 0;
  let finished = false;
  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new Error("Filmliste download aborted");
      }
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const chunkResult = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          idleTimer = setTimeout(() => {
            void reader.cancel().catch(() => {});
            reject(new Error("Filmliste download stalled"));
          }, idleTimeoutMs);
          idleTimer.unref();
          if (signal) {
            onAbort = () => {
              void reader.cancel().catch(() => {});
              reject(new Error("Filmliste download aborted"));
            };
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]).finally(() => {
        if (idleTimer) clearTimeout(idleTimer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      });
      const { done, value } = chunkResult;
      if (done) {
        finished = true;
        break;
      }
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Compressed Filmliste exceeded limit (${maxBytes} bytes)`);
      }
      yield value;
    }
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

/** Reset consecutive catalogue sync failure counter (for isolated tests). */
export function resetCatalogueSyncFailureCounter(): void {
  getSyncState().consecutiveCatalogueFailures = 0;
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
  // Honor Conditional-GET on BOTH diff and scheduled full syncs when the catalogue is populated;
  // only an explicit `force: true` manual rebuild bypasses ETag / Last-Modified checks.
  if (!options.force && status.itemCount > 0) {
    if (prevEtag) headers["If-None-Match"] = prevEtag;
    if (prevLastModified) headers["If-Modified-Since"] = prevLastModified;
  }

  const fetchController = new AbortController();
  const ingestController = new AbortController();
  const onParentAbort = () => {
    fetchController.abort();
    ingestController.abort();
  };
  if (options.signal?.aborted) onParentAbort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });

  // Fetch timeout applies ONLY until HTTP response headers arrive; local decompression + DB
  // ingestion gets its own longer timeout plus a per-chunk download idle watchdog.
  const fetchTimeout = setTimeout(() => fetchController.abort(), FETCH_TIMEOUT_MS);
  fetchTimeout.unref();
  const ingestTimeout = setTimeout(() => ingestController.abort(), INGEST_TIMEOUT_MS);
  ingestTimeout.unref();

  try {
    let response: Response;
    try {
      response = await fetchWithSafeRedirects(targetUrl, headers, {
        fetchImpl: options.fetchImpl,
        lookupHost: options.lookupHost,
        signal: fetchController.signal,
      });
    } finally {
      clearTimeout(fetchTimeout);
    }

    if (response.status === 304) {
      void response.body?.cancel().catch(() => {});
      await store.touchSyncTimestamp(effectiveMode, new Date()).catch(() => {});
      getSyncState().consecutiveCatalogueFailures = 0;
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

    const compressed = Readable.from(
      boundedResponseStream(
        response,
        MAX_DOWNLOAD_BYTES,
        STREAM_IDLE_TIMEOUT_MS,
        ingestController.signal
      )
    );
    const entryStream = parseFilmlisteXzStream(compressed, {
      minDurationSeconds,
      stats,
      signal: ingestController.signal,
      timeoutMs: INGEST_TIMEOUT_MS,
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
      // Sweep expired reconstructible cache tables opportunistically after daily full sync.
      try {
        const pruned = await pruneExpiredDatabaseCaches();
        const prunedTotal =
          pruned.sourceEnrichments +
          pruned.tvdbEpisodes +
          pruned.tvdbSeries +
          pruned.tmdbMovies +
          pruned.enqueueIntents;
        if (prunedTotal > 0) {
          logger.info("Catalogue", "Pruned expired database cache rows after full sync", {
            ...pruned,
          });
        }
      } catch (pruneError) {
        logger.warn("Catalogue", "Post-full-sync database cache sweep failed", {
          ...describeError(pruneError),
        });
      }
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

    const syncState = getSyncState();
    syncState.consecutiveCatalogueFailures = 0;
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

    for (const listener of syncState.syncedListeners) {
      try {
        await listener(result);
      } catch (err) {
        logger.warn("Catalogue", "onCatalogueSynced listener failed", { ...describeError(err) });
      }
    }
    return result;
  } catch (error) {
    const syncState = getSyncState();
    const details = describeError(error);
    const message = details.message || "Catalogue sync failed";
    logger.warn("Catalogue", "Local catalogue sync failed", {
      mode: effectiveMode,
      ...details,
    });
    await store.recordSyncError(message).catch(() => {});
    syncState.consecutiveCatalogueFailures += 1;
    if (syncState.consecutiveCatalogueFailures >= SYNC_FAILURE_ALERT_THRESHOLD) {
      void notifySyncFailure({
        source: "catalogue",
        consecutiveFailures: syncState.consecutiveCatalogueFailures,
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
    clearTimeout(fetchTimeout);
    clearTimeout(ingestTimeout);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

export async function syncLocalCatalogue(
  options: CatalogueSyncOptions = {}
): Promise<CatalogueSyncRunResult> {
  const state = getSyncState();
  if (state.inFlightSync && !options.store && !options.fetchImpl) {
    return state.inFlightSync;
  }
  state.activeSyncCount++;
  const run = runSyncInternal(options).finally(() => {
    if (state.inFlightSync === run) state.inFlightSync = null;
    state.activeSyncCount = Math.max(0, state.activeSyncCount - 1);
  });
  if (!options.store && !options.fetchImpl) {
    state.inFlightSync = run;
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
    running: getSyncState().activeSyncCount > 0,
    minDurationSeconds,
  };
}

async function runScheduledTick(): Promise<void> {
  const state = getSyncState();
  if (!writesEnabled() || state.activeSyncCount > 0) return;
  try {
    const status = await getCatalogueStore().status();
    const now = Date.now();
    const lastFullMs = status.lastFullSyncAt ? Date.parse(status.lastFullSyncAt) : 0;
    const lastDiffMs = status.lastDiffSyncAt ? Date.parse(status.lastDiffSyncAt) : 0;
    if (status.itemCount === 0 || !lastFullMs || now - lastFullMs >= FULL_SYNC_INTERVAL_MS) {
      await syncLocalCatalogue({ mode: "full", signal: state.schedulerController?.signal });
    } else if (!lastDiffMs || now - lastDiffMs >= DIFF_SYNC_INTERVAL_MS) {
      await syncLocalCatalogue({ mode: "diff", signal: state.schedulerController?.signal });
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
  const state = getSyncState();
  if (state.schedulerTimer || state.initialTimer) return;
  if (!writesEnabled()) return;
  state.schedulerController = new AbortController();
  // Defer initial tick briefly so Next.js finishes binding and readiness returns 200 immediately.
  state.initialTimer = setTimeout(() => {
    state.initialTimer = null;
    void runScheduledTick();
  }, 5_000);
  state.initialTimer.unref();
  state.schedulerTimer = setInterval(() => {
    void runScheduledTick();
  }, SCHEDULER_CHECK_INTERVAL_MS);
  state.schedulerTimer.unref();
}

export async function stopCatalogueSync(): Promise<void> {
  const state = getSyncState();
  if (state.initialTimer) {
    clearTimeout(state.initialTimer);
    state.initialTimer = null;
  }
  if (state.schedulerTimer) {
    clearInterval(state.schedulerTimer);
    state.schedulerTimer = null;
  }
  if (state.schedulerController) {
    state.schedulerController.abort();
    state.schedulerController = null;
  }
  if (state.inFlightSync) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      state.inFlightSync.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3_000);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
  await getCatalogueStore().close();
}
