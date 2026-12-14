import { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import {
  getWebhookConfig,
  notifyExpiringSoonItems,
  type ExpiringNotificationItem,
} from "@/lib/notifications";
import { getSetting } from "@/lib/settings";
import { writesEnabled } from "@/lib/write-gate";
import { listArrMovieSnapshots, listWantedArrEpisodes } from "@/inventory/store";
import { onInventorySynced } from "@/inventory/sync";
import { getCatalogueStore } from "@/catalogue/store";
import { catalogueEntryToApiItem, type CatalogueStore } from "@/catalogue/types";
import { onCatalogueSynced } from "@/catalogue/sync";
import { computeInventoryAvailability } from "@/orchestration/availability";
import {
  getStoredEnrichments,
  isInNegativeCooldown,
  urlIdentityHash,
} from "@/sources/enrichment-store";
import { enrichSourceAudio } from "@/sources/registry";
import { recordActivity } from "@/lib/activity-log";
import {
  clearDemandEnrichmentHandler,
  registerDemandEnrichmentHandler,
} from "@/lib/demand-enrichment-hook";
import type { ApiResultItem } from "@/types";

const MAX_DEMAND_QUEUE = 256;
const MAX_WANTED_CANDIDATES_PER_RUN = 120;
const DEMAND_FLUSH_DELAY_MS = 250;
const PERIODIC_WARM_INTERVAL_MS = 30 * 60 * 1000;

export interface EnrichmentWorkerStatus {
  running: boolean;
  demandQueueSize: number;
  lastWarmRunAt: string | null;
  lastWarmCandidateCount: number;
  lastWarmEnrichedCount: number;
  lastError: string | null;
}

const demandQueue = new Map<string, ApiResultItem>();
let demandTimer: ReturnType<typeof setTimeout> | null = null;
let periodicTimer: ReturnType<typeof setInterval> | null = null;
let workerController: AbortController | null = null;
let unsubscribeCatalogue: (() => void) | null = null;
let unsubscribeInventory: (() => void) | null = null;
let warmInFlight: Promise<{ candidates: number; enriched: number }> | null = null;
let drainInFlight: Promise<number> | null = null;
let isRunning = false;

let lastWarmRunAt: string | null = null;
let lastWarmCandidateCount = 0;
let lastWarmEnrichedCount = 0;
let lastError: string | null = null;

function primaryUrl(item: ApiResultItem): string {
  return item.url_video_hd || item.url_video || item.url_video_low || item.url_website || "";
}

/**
 * Priority 1: enqueue unenriched items observed during live search for non-blocking background enrichment.
 * Strictly no-ops when PINGUFUNK_WRITES_ENABLED=0.
 */
export function enqueueDemandEnrichment(items: ApiResultItem[]): number {
  if (!writesEnabled() || items.length === 0) return 0;
  let queued = 0;
  for (const item of items) {
    if (demandQueue.size >= MAX_DEMAND_QUEUE) break;
    const url = primaryUrl(item);
    if (!url) continue;
    const hash = urlIdentityHash(url);
    if (demandQueue.has(hash) || isInNegativeCooldown(hash)) continue;
    demandQueue.set(hash, item);
    queued++;
  }
  if (queued > 0 && !demandTimer && workerController && !workerController.signal.aborted) {
    demandTimer = setTimeout(() => {
      demandTimer = null;
      void drainDemandQueue();
    }, DEMAND_FLUSH_DELAY_MS);
    demandTimer.unref();
  }
  return queued;
}

export async function drainDemandQueue(signal?: AbortSignal): Promise<number> {
  if (!writesEnabled() || demandQueue.size === 0) {
    demandQueue.clear();
    return 0;
  }
  if (drainInFlight) return drainInFlight;
  const run = (async () => {
    const batch = [...demandQueue.values()].slice(0, 32);
    for (const item of batch) {
      const url = primaryUrl(item);
      if (url) demandQueue.delete(urlIdentityHash(url));
    }
    const urls = batch.map(primaryUrl).filter(Boolean);
    const stored = await getStoredEnrichments(urls);
    const pending = batch.filter((item) => {
      const url = primaryUrl(item);
      if (!url) return false;
      const row = stored.get(urlIdentityHash(url));
      return !row || row.status !== "ok";
    });
    if (pending.length === 0) return 0;
    await enrichSourceAudio(pending, new HttpRequestBudget(24, 15_000), {
      concurrency: 4,
      timeoutMs: 4_000,
      signal: signal ?? workerController?.signal,
    });
    if (demandQueue.size > 0 && workerController && !workerController.signal.aborted) {
      demandTimer = setTimeout(() => {
        demandTimer = null;
        void drainDemandQueue();
      }, DEMAND_FLUSH_DELAY_MS);
      demandTimer.unref();
    }
    return pending.length;
  })().finally(() => {
    if (drainInFlight === run) drainInFlight = null;
  });
  drainInFlight = run;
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
  if (!writesEnabled()) {
    return { candidates: 0, enriched: 0 };
  }
  if (warmInFlight && !options?.store) return warmInFlight;

  let run!: Promise<{ candidates: number; enriched: number }>;
  run = (async () => {
    isRunning = true;
    const started = Date.now();
    try {
      const store = options?.store ?? getCatalogueStore();
      const status = await store.status();
      if (status.itemCount === 0) {
        lastWarmRunAt = new Date().toISOString();
        lastWarmCandidateCount = 0;
        lastWarmEnrichedCount = 0;
        lastError = null;
        return { candidates: 0, enriched: 0 };
      }

      const [wantedEpisodes, wantedMovies] = await Promise.all([
        listWantedArrEpisodes(),
        listArrMovieSnapshots({ monitoredOnly: true, missingOnly: true }),
      ]);

      // Deduplicate series search terms (title + aliases) for series that have at least one wanted episode.
      const seriesTerms = new Map<number, string[]>();
      for (const { series } of wantedEpisodes) {
        if (seriesTerms.has(series.tvdbId)) continue;
        const terms = [
          ...new Set([series.title, ...series.aliases].map((t) => t.trim()).filter(Boolean)),
        ];
        seriesTerms.set(series.tvdbId, terms);
      }

      const candidateByHash = new Map<string, ApiResultItem>();
      const cap = options?.maxCandidates ?? MAX_WANTED_CANDIDATES_PER_RUN;
      const effectiveSignal = options?.signal ?? workerController?.signal;

      for (const terms of seriesTerms.values()) {
        if (effectiveSignal?.aborted || candidateByHash.size >= cap) break;
        for (const term of terms.slice(0, 2)) {
          const entries = await store.search({
            queries: [{ fields: ["topic", "title"], query: term }],
            limit: 40,
            sortBy: "broadcastAt",
            sortOrder: "desc",
          });
          for (const entry of entries) {
            if (candidateByHash.size >= cap) break;
            const apiItem = catalogueEntryToApiItem(entry);
            const url = primaryUrl(apiItem);
            if (!url) continue;
            const hash = urlIdentityHash(url);
            if (!candidateByHash.has(hash)) candidateByHash.set(hash, apiItem);
          }
        }
      }

      for (const movie of wantedMovies) {
        if (effectiveSignal?.aborted || candidateByHash.size >= cap) break;
        const terms = [
          ...new Set(
            [movie.title, movie.originalTitle, ...movie.aliases]
              .map((t) => t.trim())
              .filter(Boolean)
          ),
        ];
        for (const term of terms.slice(0, 2)) {
          const entries = await store.search({
            queries: [{ fields: ["topic", "title"], query: term }],
            limit: 20,
            sortBy: "broadcastAt",
            sortOrder: "desc",
          });
          for (const entry of entries) {
            if (candidateByHash.size >= cap) break;
            const apiItem = catalogueEntryToApiItem(entry);
            const url = primaryUrl(apiItem);
            if (!url) continue;
            const hash = urlIdentityHash(url);
            if (!candidateByHash.has(hash)) candidateByHash.set(hash, apiItem);
          }
        }
      }

      const candidates = [...candidateByHash.values()];
      const urls = candidates.map(primaryUrl).filter(Boolean);
      const stored = await getStoredEnrichments(urls);
      const unenriched = candidates.filter((item) => {
        const url = primaryUrl(item);
        if (!url) return false;
        const hash = urlIdentityHash(url);
        if (isInNegativeCooldown(hash)) return false;
        const row = stored.get(hash);
        return !row || row.status !== "ok";
      });

      let enriched = 0;
      if (unenriched.length > 0 && !effectiveSignal?.aborted) {
        // Rate-limited per-batch enrichment behind the shared error firewall.
        const chunkSize = 20;
        for (let i = 0; i < unenriched.length; i += chunkSize) {
          if (effectiveSignal?.aborted) break;
          const chunk = unenriched.slice(i, i + chunkSize);
          const resultMap = await enrichSourceAudio(chunk, new HttpRequestBudget(24, 15_000), {
            concurrency: 4,
            timeoutMs: 4_000,
            signal: effectiveSignal,
          });
          // Count only items that actually received new enriched facts (not untouched fallbacks).
          for (const item of chunk) {
            const variants = resultMap.get(item);
            if (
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
            ) {
              enriched++;
            }
          }
        }
      }

      lastWarmRunAt = new Date().toISOString();
      lastWarmCandidateCount = candidates.length;
      lastWarmEnrichedCount = enriched;
      lastError = null;

      recordActivity({
        category: "sync",
        type: "enrichment.warm",
        target: `${enriched}/${candidates.length} Kandidaten`,
        durationMs: Date.now() - started,
        resultCount: enriched,
        outcome: "ok",
      });

      await dispatchExpiringSoonNotifications(store);

      return { candidates: candidates.length, enriched };
    } catch (error) {
      const details = describeError(error);
      lastError = details.message ?? "Enrichment failed";
      logger.warn("EnrichmentWorker", "Wanted inventory pre-warm failed", { ...details });
      return { candidates: 0, enriched: 0 };
    } finally {
      isRunning = false;
      if (warmInFlight === run) warmInFlight = null;
    }
  })();

  if (!options?.store) warmInFlight = run;
  return run;
}

async function dispatchExpiringSoonNotifications(store: CatalogueStore): Promise<void> {
  try {
    if (!writesEnabled()) return;
    const enabled = (await getSetting("notifications.onExpiringSoon")) === "true";
    if (!enabled) return;
    const webhook = await getWebhookConfig();
    if (webhook.state !== "enabled") return;

    const rawDays = Number((await getSetting("notifications.expiringDays")) ?? "3");
    const expiringWithinDays =
      Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 14 ? rawDays : 3;
    const now = new Date();
    const nowMs = now.getTime();
    const availability = await computeInventoryAvailability({
      store,
      availability: "available",
      expiringWithinDays,
      now,
    });

    const items: ExpiringNotificationItem[] = [];
    for (const series of availability.series) {
      if (!series.earliestAvailableUntil) continue;
      const remainingDays = Math.max(
        1,
        Math.ceil((Date.parse(series.earliestAvailableUntil) - nowMs) / 86_400_000)
      );
      items.push({
        dedupKey: `series:${series.tvdbId}`,
        title: series.title,
        mediaType: "series",
        availableUntil: series.earliestAvailableUntil,
        remainingDays,
      });
    }
    for (const movie of availability.movies) {
      if (!movie.earliestAvailableUntil) continue;
      const remainingDays = Math.max(
        1,
        Math.ceil((Date.parse(movie.earliestAvailableUntil) - nowMs) / 86_400_000)
      );
      items.push({
        dedupKey: `movie:${movie.tmdbId}`,
        title: movie.title,
        mediaType: "movie",
        availableUntil: movie.earliestAvailableUntil,
        remainingDays,
      });
    }

    if (items.length > 0) {
      await notifyExpiringSoonItems(items, { nowMs });
    }
  } catch (error) {
    logger.warn("EnrichmentWorker", "Expiry notification dispatch failed", {
      ...describeError(error),
    });
  }
}

export function getEnrichmentWorkerStatus(): EnrichmentWorkerStatus {
  return {
    running: isRunning,
    demandQueueSize: demandQueue.size,
    lastWarmRunAt,
    lastWarmCandidateCount,
    lastWarmEnrichedCount,
    lastError,
  };
}

/**
 * Start background demand-driven enrichment worker.
 * Subscribes to onCatalogueSynced and onInventorySynced hooks; strictly gated by writesEnabled().
 */
export function startEnrichmentWorker(): void {
  if (workerController || !writesEnabled()) return;
  workerController = new AbortController();
  registerDemandEnrichmentHandler(enqueueDemandEnrichment);

  unsubscribeCatalogue = onCatalogueSynced(() => {
    void warmWantedInventoryEnrichment({ signal: workerController?.signal });
  });
  unsubscribeInventory = onInventorySynced(() => {
    void warmWantedInventoryEnrichment({ signal: workerController?.signal });
  });

  periodicTimer = setInterval(() => {
    void warmWantedInventoryEnrichment({ signal: workerController?.signal });
  }, PERIODIC_WARM_INTERVAL_MS);
  periodicTimer.unref();
}

export async function stopEnrichmentWorker(): Promise<void> {
  clearDemandEnrichmentHandler();
  if (demandTimer) {
    clearTimeout(demandTimer);
    demandTimer = null;
  }
  if (periodicTimer) {
    clearInterval(periodicTimer);
    periodicTimer = null;
  }
  unsubscribeCatalogue?.();
  unsubscribeCatalogue = null;
  unsubscribeInventory?.();
  unsubscribeInventory = null;
  workerController?.abort();
  workerController = null;
  demandQueue.clear();
  const active = [warmInFlight, drainInFlight].filter(Boolean) as Promise<unknown>[];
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
