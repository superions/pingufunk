import { Readable } from "node:stream";
import { logger, describeError } from "@/lib/logger";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { writesEnabled } from "@/lib/write-gate";
import { recordActivity } from "@/lib/activity-log";
import { createProcessSingleton } from "@/lib/process-singleton";
import { notifySyncFailure, SYNC_FAILURE_ALERT_THRESHOLD } from "@/lib/notifications";
import { getCatalogueStore } from "./store";
import { parseFilmlisteXzStream, type FilmlisteParseStats } from "./filmliste-parser";
import { boundedResponseStream, fetchWithSafeRedirects } from "./sync-http";
import type { CatalogueStatus, CatalogueStore } from "./types";

export { fetchWithSafeRedirects };

const FILMLISTE_FULL_URL = "https://liste.mediathekview.de/Filmliste-akt.xz";
const FILMLISTE_DIFF_URL = "https://liste.mediathekview.de/Filmliste-diff.xz";

const FULL_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DIFF_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const SCHEDULER_CHECK_INTERVAL_MS = 10 * 60 * 1000;
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024; // 256 MiB compressed safety limit
// Separate HTTP header fetch timeout (3 min) from decompression + DB ingest timeout (10 min).
const FETCH_TIMEOUT_MS = 3 * 60 * 1000;
const INGEST_TIMEOUT_MS = 10 * 60 * 1000;

export interface CatalogueSyncRunResult {
  mode: "full" | "diff" | "not_modified" | "skipped";
  itemCount: number;
  upsertedCount?: number;
  durationMs: number;
  stats?: FilmlisteParseStats;
}

export interface CatalogueSyncOptions {
  mode?: "auto" | "full" | "diff";
  /** Bypass conditional GET (`If-None-Match`/`If-Modified-Since`) only on explicit forced full syncs. */
  forceFull?: boolean;
  store?: CatalogueStore;
  fullUrl?: string;
  diffUrl?: string;
  minDurationSeconds?: number;
  fetchTimeoutMs?: number;
  ingestTimeoutMs?: number;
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
    options.forceFull === true ||
    options.mode === "full" ||
    status.itemCount === 0 ||
    !lastFullMs ||
    now - lastFullMs >= FULL_SYNC_INTERVAL_MS;
  const effectiveMode: "full" | "diff" =
    options.mode === "diff" && !options.forceFull && status.itemCount > 0
      ? "diff"
      : needsFull
        ? "full"
        : "diff";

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
  // Scheduled daily full syncs keep conditional GET (`If-None-Match`/`If-Modified-Since`);
  // only an explicit manual/settings-triggered `forceFull: true` bypasses conditional headers.
  if (!options.forceFull) {
    if (prevEtag) headers["If-None-Match"] = prevEtag;
    if (prevLastModified) headers["If-Modified-Since"] = prevLastModified;
  }

  const fetchController = new AbortController();
  const ingestController = new AbortController();
  const onParentAbort = () => {
    fetchController.abort();
    ingestController.abort();
  };
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  if (options.signal?.aborted) onParentAbort();

  const fetchTimeoutMs = options.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
  const ingestTimeoutMs = options.ingestTimeoutMs ?? INGEST_TIMEOUT_MS;
  const fetchTimer = setTimeout(() => fetchController.abort(), fetchTimeoutMs);
  fetchTimer.unref();
  let ingestTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    let response: Response;
    try {
      response = await fetchWithSafeRedirects(targetUrl, headers, {
        fetchImpl: options.fetchImpl,
        lookupHost: options.lookupHost,
        signal: fetchController.signal,
      });
    } finally {
      clearTimeout(fetchTimer);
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

    // Start independent 10-minute budget for streaming decompression + DB ingest.
    ingestTimer = setTimeout(() => ingestController.abort(), ingestTimeoutMs);
    ingestTimer.unref();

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
      boundedResponseStream(response, MAX_DOWNLOAD_BYTES, ingestController.signal)
    );
    const entryStream = parseFilmlisteXzStream(compressed, {
      minDurationSeconds,
      stats,
      signal: ingestController.signal,
      timeoutMs: ingestTimeoutMs,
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
    clearTimeout(fetchTimer);
    if (ingestTimer) clearTimeout(ingestTimer);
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
