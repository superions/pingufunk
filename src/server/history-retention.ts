import { emitQueueUpdated } from "@/lib/live-events";
import { describeError, logger } from "@/lib/logger";
import { productSettingsContext } from "@/lib/product-settings-context";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { writesEnabled } from "@/lib/write-gate";
import { acquireWorkerLease, type WorkerLease } from "./worker-lease";

const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DELETE_BATCH_SIZE = 200;
const MAX_PRUNE_BATCHES_PER_RUN = 500;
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
      for (let batch = 0; batch < MAX_PRUNE_BATCHES_PER_RUN; batch++) {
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
      // Bound RAM strictly via SQL OFFSET/LIMIT inside lease-fenced batches using the same
      // deterministic history ordering as queue-read.ts on both SQLite and PostgreSQL.
      for (let batch = 0; batch < MAX_PRUNE_BATCHES_PER_RUN; batch++) {
        const batchDeleted = await lease.mutate(async (tx) => {
          const overflow = await tx.download.findMany({
            where: { status: { in: ["completed", "failed"] } },
            orderBy: [
              { completedAt: { sort: "desc", nulls: "last" } },
              { createdAt: "desc" },
              { id: "desc" },
            ],
            skip: maxEntries,
            take: DELETE_BATCH_SIZE,
            select: { id: true },
          });
          if (overflow.length === 0) return 0;
          const capResult = await tx.download.deleteMany({
            where: {
              id: { in: overflow.map((row) => row.id) },
              status: { in: ["completed", "failed"] },
            },
          });
          return capResult.count;
        });
        deletedByCap += batchDeleted;
        if (batchDeleted < DELETE_BATCH_SIZE) break;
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
