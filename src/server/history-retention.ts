import { prisma } from "@/lib/db";
import { emitQueueUpdated } from "@/lib/live-events";
import { describeError, logger } from "@/lib/logger";
import { productSettingsContext } from "@/lib/product-settings-context";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { writesEnabled } from "@/lib/write-gate";
import { acquireWorkerLease, type WorkerLease } from "./worker-lease";

const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DELETE_BATCH_SIZE = 200;
const DAY_MS = 86_400_000;

interface HistoryPruneResult {
  deletedByAge: number;
  deletedByCap: number;
  deletedTotal: number;
  skippedReason?: "writes_disabled" | "disabled" | "lease_busy";
}

let schedulerTimer: ReturnType<typeof setInterval> | undefined;
let inflightPrune: Promise<void> | null = null;

/**
 * Prune terminal (`completed` / `failed`) database history rows according to
 * `download.historyRetentionDays` and `download.historyMaxEntries`.
 *
 * Strictly DB-only: never deletes files on disk and never touches active queue rows.
 */
export async function pruneDownloadHistory(
  existingLease?: WorkerLease
): Promise<HistoryPruneResult> {
  if (!writesEnabled()) {
    return {
      deletedByAge: 0,
      deletedByCap: 0,
      deletedTotal: 0,
      skippedReason: "writes_disabled",
    };
  }

  const [retentionDays, maxEntries] = await productSettingsContext.exit(async () => {
    const rawDays = configuredSetting(
      "download.historyRetentionDays",
      await getSetting("download.historyRetentionDays")
    );
    const rawMax = configuredSetting(
      "download.historyMaxEntries",
      await getSetting("download.historyMaxEntries")
    );
    return [Number(rawDays), Number(rawMax)] as const;
  });

  if (retentionDays <= 0 && maxEntries <= 0) {
    return {
      deletedByAge: 0,
      deletedByCap: 0,
      deletedTotal: 0,
      skippedReason: "disabled",
    };
  }

  const lease = existingLease ?? (await acquireWorkerLease());
  if (!lease) {
    return {
      deletedByAge: 0,
      deletedByCap: 0,
      deletedTotal: 0,
      skippedReason: "lease_busy",
    };
  }

  try {
    let deletedByAge = 0;
    let deletedByCap = 0;

    if (retentionDays > 0) {
      const cutoff = new Date(Date.now() - retentionDays * DAY_MS);
      // Delete in bounded lease-fenced batches so large prunes never breach the 5s tx limit.
      while (true) {
        const batchDeleted = await lease.mutate(async (tx) => {
          const expired = await tx.download.findMany({
            where: {
              status: { in: ["completed", "failed"] },
              OR: [
                { completedAt: { lt: cutoff } },
                { completedAt: null, createdAt: { lt: cutoff } },
              ],
            },
            select: { id: true },
            take: DELETE_BATCH_SIZE,
          });
          if (expired.length === 0) return 0;
          const ageResult = await tx.download.deleteMany({
            where: {
              id: { in: expired.map((row) => row.id) },
              status: { in: ["completed", "failed"] },
            },
          });
          return ageResult.count;
        });
        deletedByAge += batchDeleted;
        if (batchDeleted < DELETE_BATCH_SIZE) break;
      }
    }

    if (maxEntries > 0) {
      lease.check();
      const remainingCount = await prisma.download.count({
        where: { status: { in: ["completed", "failed"] } },
      });
      if (remainingCount > maxEntries) {
        const rows = await prisma.download.findMany({
          where: { status: { in: ["completed", "failed"] } },
          select: { id: true, completedAt: true, createdAt: true },
        });
        // Sort identically on SQLite and PostgreSQL (NULL completedAt falls back to createdAt).
        rows.sort((a, b) => {
          const timeDiff =
            (b.completedAt ?? b.createdAt).getTime() - (a.completedAt ?? a.createdAt).getTime();
          return timeDiff !== 0 ? timeDiff : b.id.localeCompare(a.id);
        });
        const overflowIds = rows.slice(maxEntries).map((row) => row.id);
        for (let i = 0; i < overflowIds.length; i += DELETE_BATCH_SIZE) {
          const chunk = overflowIds.slice(i, i + DELETE_BATCH_SIZE);
          const capResult = await lease.mutate((tx) =>
            tx.download.deleteMany({
              where: {
                id: { in: chunk },
                status: { in: ["completed", "failed"] },
              },
            })
          );
          deletedByCap += capResult.count;
        }
      }
    }

    const result: HistoryPruneResult = {
      deletedByAge,
      deletedByCap,
      deletedTotal: deletedByAge + deletedByCap,
    };

    if (result.deletedTotal > 0) {
      emitQueueUpdated("history.pruned");
      logger.info("HistoryRetention", "Pruned download history database rows", {
        deletedByAge: result.deletedByAge,
        deletedByCap: result.deletedByCap,
        deletedTotal: result.deletedTotal,
      });
    }

    return result;
  } finally {
    if (!existingLease) {
      await lease.release().catch(() => {});
    }
  }
}

export function startHistoryRetentionScheduler(): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    if (!writesEnabled() || inflightPrune) return;
    const run = pruneDownloadHistory()
      .then(() => undefined)
      .catch((error: unknown) => {
        logger.warn("HistoryRetention", "Periodic history retention run failed", {
          ...describeError(error),
        });
      })
      .finally(() => {
        if (inflightPrune === run) inflightPrune = null;
      });
    inflightPrune = run;
  }, RETENTION_INTERVAL_MS);
  schedulerTimer.unref();
}

export async function stopHistoryRetentionScheduler(): Promise<void> {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = undefined;
  }
  await inflightPrune;
}
