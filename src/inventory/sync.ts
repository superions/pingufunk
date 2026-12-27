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
import { openSonarrSession } from "@/inventory/sonarr-provider";
import { getRadarrLibrarySnapshot } from "@/inventory/radarr-provider";
import "./arr-metadata-bridge";
import {
  clearRadarrSnapshot,
  clearSonarrSnapshot,
  getInventoryCounts,
  replaceRadarrSnapshot,
  replaceSonarrSnapshot,
} from "./store";
import type { InventorySyncStatus } from "./types";

const SONARR_URL_HASH_KEY = "internal.inventory.sonarrUrlHash";
const RADARR_URL_HASH_KEY = "internal.inventory.radarrUrlHash";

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
    const items = [];
    const failedTvdbIds: number[] = [];
    for (const series of seriesList) {
      try {
        const show = await session.episodes(series, new HttpRequestBudget(4, 15_000), true);
        items.push(show);
      } catch (error) {
        failedTvdbIds.push(series.tvdbId);
        logger.warn("Inventory", "Skipping Sonarr series episodes during sync", {
          provider: "sonarr",
          tvdbId: series.tvdbId,
          ...describeError(error),
        });
      }
    }
    if (seriesList.length > 0 && items.length === 0) {
      throw new Error("All Sonarr episode fetches failed; retaining previous snapshot");
    }
    await replaceSonarrSnapshot(items, new Date(), { retainTvdbIds: failedTvdbIds });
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
    await replaceRadarrSnapshot(movies);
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
