import path from "node:path";
import { pruneExpiredDatabaseCaches, type DatabaseCachePruneResult } from "@/lib/cache";
import { databaseProvider, prisma } from "@/lib/db";
import { getDownloadBasePath } from "@/lib/download-paths";
import { getDownloadTempPath } from "@/lib/env";
import { describeError, logger } from "@/lib/logger";
import { notifyDiskLowSpace } from "@/lib/notifications";
import { getBooleanSetting, getNumberSetting, getSetting } from "@/lib/settings";
import { writesEnabled } from "@/lib/write-gate";
import { pruneActivityEvents } from "./activity-store";
import { probeFreeDiskSpace } from "./disk-space";
import { deleteOrphanFiles, scanOrphanFiles } from "./orphan-scanner";

const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface DatabaseMaintenanceResult {
  skipped: boolean;
  pruned: DatabaseCachePruneResult;
  activityEventsPruned?: number;
  sqliteOptimized: boolean;
  sqliteWalCheckpointed: boolean;
  orphansDeleted?: number;
  orphansFreedBytes?: number;
}

let maintenanceTimer: ReturnType<typeof setInterval> | undefined;
let inflightMaintenance: Promise<void> | null = null;

/**
 * Run periodic database housekeeping independently of the Filmliste catalogue sync:
 * - Prunes expired reconstructible cache rows across SQLite and PostgreSQL (`SourceEnrichment`,
 *   `TvdbEpisode`, `TvdbSeries`, `TmdbMovie`, `EnqueueIntent`, `TopicCategory`).
 * - On SQLite, runs `PRAGMA optimize` and a non-blocking `PRAGMA wal_checkpoint(PASSIVE)`.
 * - When opt-in `download.autoCleanOrphans` is enabled, cleans verified orphaned files/empty dirs.
 * Strict no-op under `PINGUFUNK_WRITES_ENABLED=0`.
 */
export async function runDatabaseMaintenance(
  now: Date = new Date()
): Promise<DatabaseMaintenanceResult> {
  if (!writesEnabled()) {
    return {
      skipped: true,
      pruned: {
        skipped: true,
        sourceEnrichments: 0,
        tvdbEpisodes: 0,
        tvdbSeries: 0,
        tmdbMovies: 0,
        enqueueIntents: 0,
        topicCategories: 0,
      },
      sqliteOptimized: false,
      sqliteWalCheckpointed: false,
    };
  }

  const pruned = await pruneExpiredDatabaseCaches(now);
  const activityEventsPruned = await pruneActivityEvents();
  const prunedTotal =
    pruned.sourceEnrichments +
    pruned.tvdbEpisodes +
    pruned.tvdbSeries +
    pruned.tmdbMovies +
    pruned.enqueueIntents +
    pruned.topicCategories +
    activityEventsPruned;

  let sqliteOptimized = false;
  let sqliteWalCheckpointed = false;

  if (databaseProvider === "sqlite") {
    try {
      await prisma.$queryRawUnsafe("PRAGMA optimize");
      sqliteOptimized = true;
    } catch (error) {
      logger.warn("DatabaseMaintenance", "SQLite PRAGMA optimize failed", {
        ...describeError(error),
      });
    }
    try {
      await prisma.$queryRawUnsafe("PRAGMA wal_checkpoint(PASSIVE)");
      sqliteWalCheckpointed = true;
    } catch (error) {
      logger.warn("DatabaseMaintenance", "SQLite WAL passive checkpoint failed", {
        ...describeError(error),
      });
    }
  }

  let orphansDeleted: number | undefined;
  let orphansFreedBytes: number | undefined;
  const autoCleanOrphans =
    (await getSetting("download.autoCleanOrphans").catch(() => null)) === "true";
  if (autoCleanOrphans) {
    try {
      const scan = await scanOrphanFiles({ nowMs: now.getTime() });
      if (scan.items.length > 0) {
        const result = await deleteOrphanFiles(
          scan.items.map(({ scope, relativePath }) => ({ scope, relativePath })),
          { nowMs: now.getTime() }
        );
        orphansDeleted = result.deleted;
        orphansFreedBytes = result.freedBytes;
        if (result.deleted > 0) {
          logger.info("DatabaseMaintenance", "Automatically cleaned orphaned download entries", {
            deleted: result.deleted,
            skipped: result.skipped,
            freedBytes: result.freedBytes,
          });
        }
      } else {
        orphansDeleted = 0;
        orphansFreedBytes = 0;
      }
    } catch (error) {
      logger.warn("DatabaseMaintenance", "Automatic orphan cleanup failed", {
        ...describeError(error),
      });
    }
  }

  if (prunedTotal > 0) {
    logger.info("DatabaseMaintenance", "Pruned expired database cache rows", {
      ...pruned,
      sqliteOptimized,
      sqliteWalCheckpointed,
    });
  }

  // Proactive opt-in low-disk-space alert check against configured threshold MiB.
  try {
    const diskAlertEnabled = await getBooleanSetting("notifications.onDiskLow");
    if (diskAlertEnabled) {
      const thresholdMiB = await getNumberSetting("notifications.diskLowThresholdMiB");
      const thresholdBytes = thresholdMiB * 1024 * 1024;
      const downloadDir = path.resolve(await getDownloadBasePath());
      const tempDir = path.resolve(getDownloadTempPath(downloadDir));

      const downloadSpace = await probeFreeDiskSpace(downloadDir);
      if (downloadSpace && downloadSpace.freeBytes < thresholdBytes) {
        await notifyDiskLowSpace(
          { mount: "download", ...downloadSpace, thresholdMiB },
          { nowMs: now.getTime() }
        );
      }
      if (tempDir !== downloadDir) {
        const tempSpace = await probeFreeDiskSpace(tempDir);
        if (tempSpace && tempSpace.freeBytes < thresholdBytes) {
          await notifyDiskLowSpace(
            { mount: "temp", ...tempSpace, thresholdMiB },
            { nowMs: now.getTime() }
          );
        }
      }
    }
  } catch (error) {
    logger.warn("DatabaseMaintenance", "Proactive low-disk-space check failed", {
      ...describeError(error),
    });
  }

  return {
    skipped: false,
    pruned,
    ...(activityEventsPruned > 0 ? { activityEventsPruned } : {}),
    sqliteOptimized,
    sqliteWalCheckpointed,
    ...(orphansDeleted !== undefined ? { orphansDeleted, orphansFreedBytes } : {}),
  };
}

/** Start the independent 6-hour DB maintenance scheduler (strict no-op when writes are disabled). */
export function startDbMaintenanceScheduler(): void {
  if (!writesEnabled() || maintenanceTimer) return;
  maintenanceTimer = setInterval(() => {
    if (!writesEnabled() || inflightMaintenance) return;
    const run = runDatabaseMaintenance()
      .then(() => undefined)
      .catch((error: unknown) => {
        logger.warn("DatabaseMaintenance", "Periodic database maintenance run failed", {
          ...describeError(error),
        });
      })
      .finally(() => {
        if (inflightMaintenance === run) inflightMaintenance = null;
      });
    inflightMaintenance = run;
  }, MAINTENANCE_INTERVAL_MS);
  maintenanceTimer.unref();
}

export async function stopDbMaintenanceScheduler(): Promise<void> {
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
    maintenanceTimer = undefined;
  }
  await inflightMaintenance;
}
