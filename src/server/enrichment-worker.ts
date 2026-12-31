import { describeError, logger } from "@/lib/logger";
import { notifyWorkerAlert } from "@/lib/notifications";
import { createProcessSingleton } from "@/lib/process-singleton";
import { readArrTagFilter } from "@/lib/arr-tag-filter";
import { getSetting } from "@/lib/settings";
import { writesEnabled } from "@/lib/write-gate";
import { listArrMovieSnapshots, listWantedArrEpisodes } from "@/inventory/store";
import { onInventorySynced } from "@/inventory/sync";
import { getCatalogueStore } from "@/catalogue/store";
import type { CatalogueStore } from "@/catalogue/types";
import { onCatalogueSynced } from "@/catalogue/sync";
import { primaryItemUrl } from "@/sources/enrichment-renditions";
import {
  getStoredEnrichments,
  isInNegativeCooldown,
  urlIdentityHash,
} from "@/sources/enrichment-store";
import { isStoredEnrichmentSettled } from "@/sources/facts-hydration";
import { recordActivity } from "@/lib/activity-log";
import {
  clearDemandEnrichmentHandler,
  registerDemandEnrichmentHandler,
} from "@/lib/demand-enrichment-hook";
import {
  collectWantedMediathekCandidates,
  collectWantedYoutubeCandidates,
  MAX_WANTED_YOUTUBE_CANDIDATES_PER_RUN,
} from "@/server/enrichment-warmup-youtube";
import {
  dispatchExpiringSoonNotifications,
  enrichItemsInPartitionedChunks,
} from "@/server/enrichment-worker-tasks";
import type { ApiResultItem } from "@/types";

export { dispatchExpiringSoonNotifications };

const MAX_DEMAND_QUEUE = 256;
const MAX_DEMAND_BATCH_SIZE = 32;
const MAX_WANTED_CANDIDATES_PER_RUN = 120;
const DEMAND_FLUSH_DELAY_MS = 250;
const PERIODIC_WARM_INTERVAL_MS = 30 * 60 * 1000;
const PERIODIC_EXPIRY_CHECK_INTERVAL_MS = 60 * 60 * 1000;

export interface EnrichmentWorkerStatus {
  running: boolean;
  demandQueueSize: number;
  lastWarmRunAt: string | null;
  lastWarmCandidateCount: number;
  lastWarmEnrichedCount: number;
  lastError: string | null;
}

interface EnrichmentWorkerRuntimeState {
  demandQueue: Map<string, ApiResultItem>;
  demandTimer: ReturnType<typeof setTimeout> | null;
  periodicTimer: ReturnType<typeof setInterval> | null;
  expiryNotificationTimer: ReturnType<typeof setInterval> | null;
  workerController: AbortController | null;
  unsubscribeCatalogue: (() => void) | null;
  unsubscribeInventory: (() => void) | null;
  warmInFlight: Promise<{ candidates: number; enriched: number }> | null;
  drainInFlight: Promise<number> | null;
  isRunning: boolean;
  lastWarmRunAt: string | null;
  lastWarmCandidateCount: number;
  lastWarmEnrichedCount: number;
  lastError: string | null;
}

/**
 * Process-wide singleton state shared across Next.js server chunks so `instrumentation.ts`
 * and `/api/system` always observe the same worker status and demand queue.
 */
function getWorkerState(): EnrichmentWorkerRuntimeState {
  return createProcessSingleton<EnrichmentWorkerRuntimeState>("server.enrichmentWorker", () => ({
    demandQueue: new Map<string, ApiResultItem>(),
    demandTimer: null,
    periodicTimer: null,
    expiryNotificationTimer: null,
    workerController: null,
    unsubscribeCatalogue: null,
    unsubscribeInventory: null,
    warmInFlight: null,
    drainInFlight: null,
    isRunning: false,
    lastWarmRunAt: null,
    lastWarmCandidateCount: 0,
    lastWarmEnrichedCount: 0,
    lastError: null,
  }));
}

function scheduleDemandDrain(): void {
  const state = getWorkerState();
  if (state.demandTimer || !state.workerController || state.workerController.signal.aborted) return;
  state.demandTimer = setTimeout(() => {
    state.demandTimer = null;
    void drainDemandQueue().catch((error) => {
      logger.warn("EnrichmentWorker", "Scheduled demand enrichment drain failed", {
        ...describeError(error),
      });
    });
  }, DEMAND_FLUSH_DELAY_MS);
  state.demandTimer.unref();
}

/**
 * Priority 1: enqueue unenriched items observed during live search for non-blocking background enrichment.
 * Strictly no-ops when PINGUFUNK_WRITES_ENABLED=0.
 */
export function enqueueDemandEnrichment(items: ApiResultItem[]): number {
  const state = getWorkerState();
  if (!writesEnabled() || items.length === 0) return 0;
  let queued = 0;
  for (const item of items) {
    if (state.demandQueue.size >= MAX_DEMAND_QUEUE) break;
    const url = primaryItemUrl(item);
    if (!url) continue;
    const hash = urlIdentityHash(url);
    if (state.demandQueue.has(hash) || isInNegativeCooldown(hash)) continue;
    state.demandQueue.set(hash, item);
    queued++;
  }
  if (queued > 0) scheduleDemandDrain();
  return queued;
}

export async function drainDemandQueue(signal?: AbortSignal): Promise<number> {
  const state = getWorkerState();
  if (!writesEnabled() || state.demandQueue.size === 0) {
    state.demandQueue.clear();
    return 0;
  }
  const effectiveSignal = signal ?? state.workerController?.signal;
  if (effectiveSignal?.aborted) return 0;
  if (state.drainInFlight) return state.drainInFlight;
  const run = (async () => {
    try {
      const batch = [...state.demandQueue.values()].slice(0, MAX_DEMAND_BATCH_SIZE);
      for (const item of batch) {
        const url = primaryItemUrl(item);
        if (url) state.demandQueue.delete(urlIdentityHash(url));
      }
      const stored = await getStoredEnrichments(batch.map(primaryItemUrl).filter(Boolean));
      const pending = batch.filter((item) => {
        const url = primaryItemUrl(item);
        if (!url) return false;
        const row = stored.get(urlIdentityHash(url));
        return !isStoredEnrichmentSettled(item, row, url);
      });
      const processed =
        pending.length > 0
          ? (await enrichItemsInPartitionedChunks(pending, effectiveSignal)).processed
          : 0;
      return processed;
    } catch (error) {
      logger.warn("EnrichmentWorker", "Demand enrichment drain failed", {
        ...describeError(error),
      });
      return 0;
    }
  })().finally(() => {
    if (state.drainInFlight === run) state.drainInFlight = null;
    if (state.demandQueue.size > 0 && !effectiveSignal?.aborted) scheduleDemandDrain();
  });
  state.drainInFlight = run;
  return run;
}

/**
 * Priority 2: Demand-driven pre-warming of ONLY wanted missing (and optional cutoff-unmet)
 * ArrInventory titles joined locally against CatalogueStore. Unmonitored/unreleased catalogue
 * items generate 0 API calls.
 */
export async function warmWantedInventoryEnrichment(options?: {
  store?: CatalogueStore;
  maxCandidates?: number;
  signal?: AbortSignal;
}): Promise<{ candidates: number; enriched: number }> {
  const state = getWorkerState();
  if (!writesEnabled()) {
    return { candidates: 0, enriched: 0 };
  }
  if (state.warmInFlight && !options?.store) return state.warmInFlight;

  let run!: Promise<{ candidates: number; enriched: number }>;
  run = (async () => {
    state.isRunning = true;
    const started = Date.now();
    try {
      const store = options?.store ?? getCatalogueStore();
      const [
        status,
        youtubeEnabledSetting,
        rawIncludeCutoff,
        rawSonarrTagFilter,
        rawRadarrTagFilter,
      ] = await Promise.all([
        store.status(),
        getSetting("provider.youtube.enabled"),
        getSetting("inventory.includeCutoffUnmet").catch(() => null),
        getSetting("integration.sonarr.tagFilter").catch(() => null),
        getSetting("integration.radarr.tagFilter").catch(() => null),
      ]);
      const youtubeEnabled = youtubeEnabledSetting === "true";
      if (status.itemCount === 0 && !youtubeEnabled) {
        state.lastWarmRunAt = new Date().toISOString();
        state.lastWarmCandidateCount = 0;
        state.lastWarmEnrichedCount = 0;
        state.lastError = null;
        return { candidates: 0, enriched: 0 };
      }

      const includeCutoffUnmet = rawIncludeCutoff === "true";
      const sonarrTagFilter = readArrTagFilter(rawSonarrTagFilter);
      const radarrTagFilter = readArrTagFilter(rawRadarrTagFilter);

      const [wantedEpisodes, wantedMovies] = await Promise.all([
        listWantedArrEpisodes({ includeCutoffUnmet, tagFilter: sonarrTagFilter }),
        listArrMovieSnapshots({
          monitoredOnly: true,
          missingOnly: true,
          includeCutoffUnmet,
          excludeUnreleased: true,
          tagFilter: radarrTagFilter,
        }),
      ]);

      const cap = options?.maxCandidates ?? MAX_WANTED_CANDIDATES_PER_RUN;
      const effectiveSignal = options?.signal ?? state.workerController?.signal;
      const mediathekWarmup =
        status.itemCount > 0
          ? await collectWantedMediathekCandidates(
              store,
              wantedEpisodes,
              wantedMovies,
              cap,
              effectiveSignal
            )
          : { matchedCount: 0, unenriched: [] };

      const youtubeWarmup = youtubeEnabled
        ? await collectWantedYoutubeCandidates(
            wantedEpisodes,
            wantedMovies,
            effectiveSignal,
            Math.min(MAX_WANTED_YOUTUBE_CANDIDATES_PER_RUN, Math.max(0, cap))
          )
        : { matchedCount: 0, unenriched: [] };
      const totalCandidates = mediathekWarmup.matchedCount + youtubeWarmup.matchedCount;
      const unenriched = [...mediathekWarmup.unenriched, ...youtubeWarmup.unenriched];

      let enriched = 0;
      if (unenriched.length > 0 && !effectiveSignal?.aborted) {
        ({ enriched } = await enrichItemsInPartitionedChunks(unenriched, effectiveSignal));
      }

      state.lastWarmRunAt = new Date().toISOString();
      state.lastWarmCandidateCount = totalCandidates;
      state.lastWarmEnrichedCount = enriched;
      state.lastError = null;

      recordActivity({
        category: "sync",
        type: "enrichment.warm",
        target: `${enriched}/${totalCandidates} Kandidaten`,
        durationMs: Date.now() - started,
        resultCount: enriched,
        outcome: "ok",
      });

      return { candidates: totalCandidates, enriched };
    } catch (error) {
      const details = describeError(error);
      state.lastError = details.message ?? "Enrichment failed";
      logger.warn("EnrichmentWorker", "Wanted inventory pre-warm failed", { ...details });
      void notifyWorkerAlert({
        kind: "enrichment_degraded",
        source: "enrichment-worker",
        error: state.lastError,
      });
      return { candidates: 0, enriched: 0 };
    } finally {
      state.isRunning = false;
      if (state.warmInFlight === run) state.warmInFlight = null;
    }
  })();

  if (!options?.store) state.warmInFlight = run;
  return run;
}

export function getEnrichmentWorkerStatus(): EnrichmentWorkerStatus {
  const state = getWorkerState();
  return {
    running: state.isRunning,
    demandQueueSize: state.demandQueue.size,
    lastWarmRunAt: state.lastWarmRunAt,
    lastWarmCandidateCount: state.lastWarmCandidateCount,
    lastWarmEnrichedCount: state.lastWarmEnrichedCount,
    lastError: state.lastError,
  };
}

/**
 * Start background demand-driven enrichment worker.
 * Subscribes to onCatalogueSynced and onInventorySynced hooks; strictly gated by writesEnabled().
 */
export function startEnrichmentWorker(): void {
  const state = getWorkerState();
  if (state.workerController || !writesEnabled()) return;
  state.workerController = new AbortController();
  registerDemandEnrichmentHandler(enqueueDemandEnrichment);
  const triggerWarm = () =>
    void warmWantedInventoryEnrichment({ signal: state.workerController?.signal });
  state.unsubscribeCatalogue = onCatalogueSynced(triggerWarm);
  state.unsubscribeInventory = onInventorySynced(triggerWarm);
  state.periodicTimer = setInterval(triggerWarm, PERIODIC_WARM_INTERVAL_MS);
  state.periodicTimer.unref();
  state.expiryNotificationTimer = setInterval(
    () => void dispatchExpiringSoonNotifications(),
    PERIODIC_EXPIRY_CHECK_INTERVAL_MS
  );
  state.expiryNotificationTimer.unref();
}

export async function stopEnrichmentWorker(): Promise<void> {
  const state = getWorkerState();
  clearDemandEnrichmentHandler();
  if (state.demandTimer) {
    clearTimeout(state.demandTimer);
    state.demandTimer = null;
  }
  if (state.periodicTimer) {
    clearInterval(state.periodicTimer);
    state.periodicTimer = null;
  }
  if (state.expiryNotificationTimer) {
    clearInterval(state.expiryNotificationTimer);
    state.expiryNotificationTimer = null;
  }
  state.unsubscribeCatalogue?.();
  state.unsubscribeCatalogue = null;
  state.unsubscribeInventory?.();
  state.unsubscribeInventory = null;
  state.workerController?.abort();
  state.workerController = null;
  state.demandQueue.clear();
  const active = [state.warmInFlight, state.drainInFlight].filter(Boolean) as Promise<unknown>[];
  if (active.length > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(active),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 2_000);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
}
