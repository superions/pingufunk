import { createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { writesEnabled } from "@/lib/write-gate";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import { createProcessSingleton } from "@/lib/process-singleton";
import { recordActivity } from "@/lib/activity-log";
import { notifySyncFailure, SYNC_FAILURE_ALERT_THRESHOLD } from "@/lib/notifications";
import { openSonarrSession, type SonarrShow } from "@/inventory/sonarr-provider";
import { getRadarrLibrarySnapshot } from "@/inventory/radarr-provider";
import { resolveArrTagLabels } from "./arr-tags-cutoff";
import "./arr-metadata-bridge";
import {
  clearRadarrSnapshot,
  clearSonarrSnapshot,
  getInventoryCounts,
  RADARR_LAST_SYNCED_AT_KEY,
  RADARR_PAYLOAD_HASH_KEY,
  replaceRadarrSnapshot,
  replaceSonarrSnapshot,
  SONARR_LAST_SYNCED_AT_KEY,
  SONARR_PAYLOAD_HASH_KEY,
} from "./store";
import { hashRadarrPayloadStream, hashSonarrPayloadStream } from "./store-mappers";
import type { InventorySyncStatus } from "./types";

const SONARR_URL_HASH_KEY = "internal.inventory.sonarrUrlHash";
const RADARR_URL_HASH_KEY = "internal.inventory.radarrUrlHash";
/** Bounded concurrency for per-series Sonarr episode fetches (avoids serial N+1 stalls). */
const SONARR_EPISODE_SYNC_CONCURRENCY = 5;

type SyncHook = () => void | Promise<void>;

function state() {
  return createProcessSingleton("inventory.sync", () => ({
    inFlight: null as Promise<InventorySyncStatus> | null,
    timer: null as ReturnType<typeof setInterval> | null,
    schedulerGeneration: 0,
    sonarrLastError: null as string | null,
    radarrLastError: null as string | null,
    sonarrConsecutiveFailures: 0,
    radarrConsecutiveFailures: 0,
    hooks: new Set<SyncHook>(),
  }));
}

/** Reset consecutive Sonarr/Radarr failure counters (for isolated tests). */
export function resetInventorySyncFailureCounters(): void {
  const current = state();
  current.sonarrConsecutiveFailures = 0;
  current.radarrConsecutiveFailures = 0;
}

/** Register a post-sync listener (e.g. demand-driven enrichment worker). */
export function onInventorySynced(hook: SyncHook): () => void {
  state().hooks.add(hook);
  return () => state().hooks.delete(hook);
}

function hashUrl(url: string): string {
  return createHash("sha256").update(url.trim()).digest("hex");
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (true) {
        const index = cursor++;
        if (index >= items.length) return;
        await worker(items[index]);
      }
    })
  );
}

async function upsertConfigValue(key: string, value: string): Promise<void> {
  await prisma.config.upsert({
    where: { key },
    create: { key, value },
    update: { value },
  });
}

async function syncIntervalMinutes(): Promise<number> {
  try {
    return Number(
      configuredSetting(
        "inventory.syncIntervalMinutes",
        await getSetting("inventory.syncIntervalMinutes")
      )
    );
  } catch {
    return 15;
  }
}

async function reconcileUrlIdentity(
  configKey: string,
  enabled: boolean,
  url: string | null,
  clearSnapshot: () => Promise<void>
): Promise<void> {
  if (!writesEnabled()) return;
  const previous = await prisma.config.findUnique({ where: { key: configKey } });
  if (!enabled || !url?.trim()) {
    await clearSnapshot();
    if (previous) await prisma.config.delete({ where: { key: configKey } }).catch(() => {});
    return;
  }
  const currentHash = hashUrl(url);
  if (previous && previous.value !== currentHash) {
    // Instance URL changed: drop the stale snapshot before importing the new instance.
    await clearSnapshot();
  }
  await prisma.config.upsert({
    where: { key: configKey },
    create: { key: configKey, value: currentHash },
    update: { value: currentHash },
  });
}

async function runSonarrSync(): Promise<boolean> {
  const enabled = (await getSetting("integration.sonarr.enabled")) === "true";
  const url = await getSetting("integration.sonarr.url");
  await reconcileUrlIdentity(SONARR_URL_HASH_KEY, enabled, url, clearSonarrSnapshot);
  if (!enabled) {
    state().sonarrLastError = null;
    state().sonarrConsecutiveFailures = 0;
    return false;
  }
  const startedAt = Date.now();
  try {
    const session = await openSonarrSession();
    if (!session) return false;
    const seriesList = await session.inventory(new HttpRequestBudget(8, 15_000), true);
    const [tagMap, cutoffMap] = await Promise.all([
      session.tags(new HttpRequestBudget(2, 10_000)),
      session.cutoffUnmet(new HttpRequestBudget(12, 15_000)),
    ]);
    const enrichedSeriesList = seriesList.map((series) => ({
      ...series,
      tags: resolveArrTagLabels(series.tagIds, tagMap),
    }));
    const items: SonarrShow[] = [];
    const failedTvdbIds: number[] = [];

    const monitoredSeries = enrichedSeriesList.filter((series) => series.monitored);
    // Unmonitored series never produce wanted episodes -> skip per-series episode HTTP calls.
    for (const series of enrichedSeriesList) {
      if (!series.monitored) {
        items.push({ series, episodes: [] });
      }
    }

    let monitoredSucceeded = 0;
    await runWithConcurrency(monitoredSeries, SONARR_EPISODE_SYNC_CONCURRENCY, async (series) => {
      try {
        const show = await session.episodes(series, new HttpRequestBudget(4, 15_000), true);
        const unmonitoredSeasons = new Set(series.unmonitoredSeasons ?? []);
        items.push({
          series,
          episodes: show.episodes.map((ep) => {
            const cutoffInfo = cutoffMap.get(ep.sonarrId);
            const seasonUnmonitored = unmonitoredSeasons.has(ep.seasonNumber);
            return {
              ...ep,
              monitored: ep.monitored && !seasonUnmonitored,
              cutoffUnmet: Boolean(cutoffInfo),
              currentQuality: cutoffInfo?.currentQuality ?? ep.currentQuality ?? null,
              currentLanguages: cutoffInfo?.currentLanguages ?? ep.currentLanguages ?? [],
            };
          }),
        });
        monitoredSucceeded++;
      } catch (error) {
        failedTvdbIds.push(series.tvdbId);
        logger.warn("Inventory", "Skipping Sonarr series episodes during sync", {
          provider: "sonarr",
          tvdbId: series.tvdbId,
          ...describeError(error),
        });
      }
    });

    if (monitoredSeries.length > 0 && monitoredSucceeded === 0) {
      throw new Error("All Sonarr episode fetches failed; retaining previous snapshot");
    }
    const syncedAt = new Date();
    if (failedTvdbIds.length > 0) {
      await replaceSonarrSnapshot(items, syncedAt, { retainTvdbIds: failedTvdbIds });
      // Partial snapshot must invalidate the payload hash so the next full sync always reconciles.
      await prisma.config.deleteMany({ where: { key: SONARR_PAYLOAD_HASH_KEY } });
      await upsertConfigValue(SONARR_LAST_SYNCED_AT_KEY, syncedAt.toISOString());
    } else {
      const payloadHash = hashSonarrPayloadStream(items);
      const previousHash = await prisma.config.findUnique({
        where: { key: SONARR_PAYLOAD_HASH_KEY },
      });
      if (previousHash?.value === payloadHash) {
        // Identical snapshot payload: skip DB delta writes and only refresh LastSyncedAt.
        await upsertConfigValue(SONARR_LAST_SYNCED_AT_KEY, syncedAt.toISOString());
      } else {
        await replaceSonarrSnapshot(items, syncedAt);
        await upsertConfigValue(SONARR_PAYLOAD_HASH_KEY, payloadHash);
        await upsertConfigValue(SONARR_LAST_SYNCED_AT_KEY, syncedAt.toISOString());
      }
    }
    state().sonarrConsecutiveFailures = 0;
    state().sonarrLastError =
      failedTvdbIds.length > 0 ? `partial_episodes:${failedTvdbIds.length}` : null;
    recordActivity({
      category: "sync",
      type: "inventory.sonarr",
      target: `${items.length} Serien`,
      durationMs: Date.now() - startedAt,
      resultCount: items.reduce((sum, entry) => sum + entry.episodes.length, 0),
      outcome: failedTvdbIds.length > 0 ? "partial" : "ok",
      ...(failedTvdbIds.length > 0 ? { errorCode: "sonarr_partial_episodes" } : {}),
    });
    return true;
  } catch (error) {
    const summary = describeError(error);
    state().sonarrLastError = summary.code ?? summary.errorName;
    state().sonarrConsecutiveFailures += 1;
    if (state().sonarrConsecutiveFailures >= SYNC_FAILURE_ALERT_THRESHOLD) {
      void notifySyncFailure({
        source: "sonarr",
        consecutiveFailures: state().sonarrConsecutiveFailures,
        error: summary.message ?? summary.code ?? summary.errorName,
      });
    }
    logger.warn("Inventory", "Sonarr inventory sync failed; retaining previous snapshot", {
      provider: "sonarr",
      ...summary,
    });
    recordActivity({
      category: "sync",
      type: "inventory.sonarr",
      target: "Sonarr",
      durationMs: Date.now() - startedAt,
      outcome: "error",
      errorCode: state().sonarrLastError ?? undefined,
    });
    return false;
  }
}

async function runRadarrSync(): Promise<boolean> {
  const enabled = (await getSetting("integration.radarr.enabled")) === "true";
  const url = await getSetting("integration.radarr.url");
  await reconcileUrlIdentity(RADARR_URL_HASH_KEY, enabled, url, clearRadarrSnapshot);
  if (!enabled) {
    state().radarrLastError = null;
    state().radarrConsecutiveFailures = 0;
    return false;
  }
  const startedAt = Date.now();
  try {
    const budget = new HttpRequestBudget(4, 15_000);
    const movies = await getRadarrLibrarySnapshot(budget);
    const syncedAt = new Date();
    const payloadHash = hashRadarrPayloadStream(movies);
    const previousHash = await prisma.config.findUnique({
      where: { key: RADARR_PAYLOAD_HASH_KEY },
    });
    if (previousHash?.value === payloadHash) {
      await upsertConfigValue(RADARR_LAST_SYNCED_AT_KEY, syncedAt.toISOString());
    } else {
      await replaceRadarrSnapshot(movies, syncedAt);
      await upsertConfigValue(RADARR_PAYLOAD_HASH_KEY, payloadHash);
      await upsertConfigValue(RADARR_LAST_SYNCED_AT_KEY, syncedAt.toISOString());
    }
    state().radarrConsecutiveFailures = 0;
    state().radarrLastError = null;
    recordActivity({
      category: "sync",
      type: "inventory.radarr",
      target: `${movies.length} Filme`,
      durationMs: Date.now() - startedAt,
      resultCount: movies.length,
      outcome: "ok",
    });
    return true;
  } catch (error) {
    const summary = describeError(error);
    state().radarrLastError = summary.code ?? summary.errorName;
    state().radarrConsecutiveFailures += 1;
    if (state().radarrConsecutiveFailures >= SYNC_FAILURE_ALERT_THRESHOLD) {
      void notifySyncFailure({
        source: "radarr",
        consecutiveFailures: state().radarrConsecutiveFailures,
        error: summary.message ?? summary.code ?? summary.errorName,
      });
    }
    logger.warn("Inventory", "Radarr inventory sync failed; retaining previous snapshot", {
      provider: "radarr",
      ...summary,
    });
    recordActivity({
      category: "sync",
      type: "inventory.radarr",
      target: "Radarr",
      durationMs: Date.now() - startedAt,
      outcome: "error",
      errorCode: state().radarrLastError ?? undefined,
    });
    return false;
  }
}

/** Synchronize both Arr read-only snapshots. No-op when PINGUFUNK_WRITES_ENABLED=0. */
export async function syncArrInventory(): Promise<InventorySyncStatus> {
  if (!writesEnabled()) return getInventorySyncStatus();
  const current = state();
  if (current.inFlight) return current.inFlight;
  const run = (async () => {
    try {
      const [sonarrOk, radarrOk] = await Promise.all([runSonarrSync(), runRadarrSync()]);
      if (sonarrOk || radarrOk) {
        for (const hook of current.hooks) {
          void Promise.resolve(hook()).catch((error) => {
            logger.warn("Inventory", "Post-sync hook failed", { ...describeError(error) });
          });
        }
      }
      return await getInventorySyncStatus();
    } finally {
      current.inFlight = null;
    }
  })();
  current.inFlight = run;
  return run;
}

export async function getInventorySyncStatus(): Promise<InventorySyncStatus> {
  const [sonarrEnabled, radarrEnabled, intervalMinutes, counts] = await Promise.all([
    getSetting("integration.sonarr.enabled").then((v) => v === "true"),
    getSetting("integration.radarr.enabled").then((v) => v === "true"),
    syncIntervalMinutes(),
    getInventoryCounts(),
  ]);
  const staleThresholdMs = Math.max(intervalMinutes * 2, 30) * 60_000;
  const now = Date.now();
  const isStale = (enabled: boolean, syncedAt: Date | null) =>
    enabled && (!syncedAt || now - syncedAt.getTime() > staleThresholdMs);

  return {
    syncing: state().inFlight !== null,
    intervalMinutes,
    sonarr: {
      enabled: sonarrEnabled,
      count: counts.seriesCount,
      episodeCount: counts.episodeCount,
      missingCount: counts.missingEpisodeCount,
      lastSyncedAt: counts.sonarrLastSyncedAt?.toISOString() ?? null,
      stale: isStale(sonarrEnabled, counts.sonarrLastSyncedAt),
      lastError: state().sonarrLastError,
    },
    radarr: {
      enabled: radarrEnabled,
      count: counts.movieCount,
      missingCount: counts.missingMovieCount,
      lastSyncedAt: counts.radarrLastSyncedAt?.toISOString() ?? null,
      stale: isStale(radarrEnabled, counts.radarrLastSyncedAt),
      lastError: state().radarrLastError,
    },
  };
}

export function startInventorySync(): void {
  if (!writesEnabled()) return;
  const current = state();
  if (current.timer) return;
  const generation = ++current.schedulerGeneration;
  void syncArrInventory().catch(() => {});
  void syncIntervalMinutes().then((minutes) => {
    if (current.timer || current.schedulerGeneration !== generation) return;
    current.timer = setInterval(
      () => {
        if (!writesEnabled()) return;
        void syncArrInventory().catch(() => {});
      },
      Math.max(1, minutes) * 60_000
    );
    current.timer.unref();
  });
}

const STOP_DRAIN_TIMEOUT_MS = 3_000;

export async function stopInventorySync(): Promise<void> {
  const current = state();
  current.schedulerGeneration++;
  if (current.timer) {
    clearInterval(current.timer);
    current.timer = null;
  }
  const running = current.inFlight;
  if (!running) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      running.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_DRAIN_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
