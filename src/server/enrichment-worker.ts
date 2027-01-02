import { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import { createProcessSingleton } from "@/lib/process-singleton";
import {
  getWebhookConfig,
  notifyExpiringSoonItems,
  type ExpiringNotificationItem,
} from "@/lib/notifications";
import { getSetting } from "@/lib/settings";
import { isArrMovieUnreleased } from "@/lib/arr-movie-status";
import { writesEnabled } from "@/lib/write-gate";
import { listArrMovieSnapshots, listWantedArrEpisodes } from "@/inventory/store";
import { onInventorySynced } from "@/inventory/sync";
import { getCatalogueStore } from "@/catalogue/store";
import type { CatalogueStore } from "@/catalogue/types";
import { onCatalogueSynced } from "@/catalogue/sync";
import { computeInventoryAvailability } from "@/orchestration/availability";
import { primaryItemUrl } from "@/sources/enrichment-renditions";
import {
  getStoredEnrichments,
  isInNegativeCooldown,
  urlIdentityHash,
} from "@/sources/enrichment-store";
import { isStoredEnrichmentSettled } from "@/sources/facts-hydration";
import { enrichSourceAudio, resolveSourceWarmupLane } from "@/sources/registry";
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
import type { ApiResultItem } from "@/types";

const MAX_DEMAND_QUEUE = 256;
const MAX_DEMAND_BATCH_SIZE = 32;
const MAX_WANTED_CANDIDATES_PER_RUN = 120;
const DEMAND_FLUSH_DELAY_MS = 250;
const PERIODIC_WARM_INTERVAL_MS = 30 * 60 * 1000;
const PERIODIC_EXPIRY_CHECK_INTERVAL_MS = 60 * 60 * 1000;

// Mediathek omits timeoutMs so batch-enrichment honors per-module timeouts (8s ZDF vs 4s others).
// 3 items at concurrency 3 keeps 1 wave <= 8s inside the 15s HttpRequestBudget ceiling.
const CHUNK_PROFILES: Record<
  "mediathek" | "youtube",
  {
    chunkSize: number;
    concurrency: number;
    timeoutMs?: number;
    budgetAttempts: number;
    budgetMs: number;
  }
> = {
  mediathek: { chunkSize: 3, concurrency: 3, budgetAttempts: 24, budgetMs: 15_000 },
  youtube: { chunkSize: 2, concurrency: 2, timeoutMs: 10_000, budgetAttempts: 8, budgetMs: 15_000 },
};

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

function hasEnrichedFacts(item: ApiResultItem, variants: ApiResultItem[] | undefined): boolean {
  return Boolean(
    variants?.some(
      (v) =>
        v !== item &&
        Boolean(
          v.audioLanguage ||
          v.sourceVideoDimensions?.length ||
          v.audioDescription ||
          v.originalVersion ||
          v.signLanguage ||
          v.clearSpeech
        )
    )
  );
}

/**
 * Partition pending items into Mediathek HTTP and YouTube subprocess lanes and process each lane
 * in fresh bounded chunks so slow yt-dlp subprocesses never starve Mediathek HTTP items.
 */
async function enrichItemsInPartitionedChunks(
  items: ApiResultItem[],
  signal?: AbortSignal
): Promise<{ processed: number; enriched: number }> {
  const mediathekItems: ApiResultItem[] = [];
  const youtubeItems: ApiResultItem[] = [];
  for (const item of items) {
    if (resolveSourceWarmupLane(item) === "subprocess") youtubeItems.push(item);
    else mediathekItems.push(item);
  }

  let processed = 0;
  let enriched = 0;
  const lanes = [
    { laneItems: mediathekItems, profile: CHUNK_PROFILES.mediathek },
    { laneItems: youtubeItems, profile: CHUNK_PROFILES.youtube },
  ];

  for (const { laneItems, profile } of lanes) {
    for (let i = 0; i < laneItems.length; i += profile.chunkSize) {
      if (signal?.aborted) return { processed, enriched };
      const chunk = laneItems.slice(i, i + profile.chunkSize);
      const resultMap = await enrichSourceAudio(
        chunk,
        new HttpRequestBudget(profile.budgetAttempts, profile.budgetMs),
        {
          concurrency: profile.concurrency,
          ...(profile.timeoutMs !== undefined ? { timeoutMs: profile.timeoutMs } : {}),
          signal,
        }
      );
      processed += chunk.length;
      for (const item of chunk) {
        if (hasEnrichedFacts(item, resultMap.get(item))) enriched++;
      }
    }
  }
  return { processed, enriched };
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
 * Priority 2: Demand-driven pre-warming of ONLY wanted missing ArrInventory titles
 * joined locally against CatalogueStore. Unmonitored catalogue items generate 0 API calls.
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
      const [status, youtubeEnabledSetting] = await Promise.all([
        store.status(),
        getSetting("provider.youtube.enabled"),
      ]);
      const youtubeEnabled = youtubeEnabledSetting === "true";
      if (status.itemCount === 0 && !youtubeEnabled) {
        state.lastWarmRunAt = new Date().toISOString();
        state.lastWarmCandidateCount = 0;
        state.lastWarmEnrichedCount = 0;
        state.lastError = null;
        return { candidates: 0, enriched: 0 };
      }

      const [wantedEpisodes, allWantedMovies] = await Promise.all([
        listWantedArrEpisodes(),
        listArrMovieSnapshots({ monitoredOnly: true, missingOnly: true }),
      ]);
      // Skip unreleased/announced Radarr movies so background warmup never wastes API calls.
      const wantedMovies = allWantedMovies.filter(
        (movie) => !isArrMovieUnreleased(movie.status, movie.minimumAvailability)
      );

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
      return { candidates: 0, enriched: 0 };
    } finally {
      state.isRunning = false;
      if (state.warmInFlight === run) state.warmInFlight = null;
    }
  })();

  if (!options?.store) state.warmInFlight = run;
  return run;
}

/**
 * Check monitored missing inventory items expiring soon and dispatch deduplicated webhooks.
 * Runs on its own periodic interval trigger decoupled from warmup side effects.
 */
export async function dispatchExpiringSoonNotifications(store?: CatalogueStore): Promise<void> {
  try {
    if (!writesEnabled()) return;
    const enabled = (await getSetting("notifications.onExpiringSoon")) === "true";
    if (!enabled) return;
    const webhook = await getWebhookConfig();
    if (webhook.state !== "enabled") return;

    const effectiveStore = store ?? getCatalogueStore();
    const rawDays = Number((await getSetting("notifications.expiringDays")) ?? "3");
    const expiringWithinDays =
      Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 14 ? rawDays : 3;
    const now = new Date();
    const nowMs = now.getTime();
    const availability = await computeInventoryAvailability({
      store: effectiveStore,
      availability: "available",
      expiringWithinDays,
      now,
    });

    const items: ExpiringNotificationItem[] = [];
    const pushExpiring = (
      dedupKey: string,
      title: string,
      mediaType: "series" | "movie",
      availableUntil: string | null
    ) => {
      if (!availableUntil) return;
      const remainingDays = Math.max(
        1,
        Math.ceil((Date.parse(availableUntil) - nowMs) / 86_400_000)
      );
      items.push({ dedupKey, title, mediaType, availableUntil, remainingDays });
    };
    for (const s of availability.series)
      pushExpiring(`series:${s.tvdbId}`, s.title, "series", s.earliestAvailableUntil);
    for (const m of availability.movies)
      pushExpiring(`movie:${m.tmdbId}`, m.title, "movie", m.earliestAvailableUntil);
    if (items.length > 0) await notifyExpiringSoonItems(items, { nowMs });
  } catch (error) {
    logger.warn("EnrichmentWorker", "Expiry notification dispatch failed", {
      ...describeError(error),
    });
  }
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
