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

async function pruneExpiredByStatus(
  lease: WorkerLease,
  statuses: readonly ("completed" | "failed")[],
  retentionDays: number
): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * DAY_MS);
  const statusList = [...statuses];
  let deleted = 0;
  // Delete in bounded lease-fenced batches so large prunes never breach the 5s tx limit.
  while (true) {
    const batchDeleted = await lease.mutate(async (tx) => {
      const expired = await tx.download.findMany({
        where: {
          status: { in: statusList },
          OR: [{ completedAt: { lt: cutoff } }, { completedAt: null, createdAt: { lt: cutoff } }],
        },
        select: { id: true },
        take: DELETE_BATCH_SIZE,
      });
      if (expired.length === 0) return 0;
      const ageResult = await tx.download.deleteMany({
        where: {
          id: { in: expired.map((row) => row.id) },
          status: { in: statusList },
        },
      });
      return ageResult.count;
    });
    deleted += batchDeleted;
    if (batchDeleted < DELETE_BATCH_SIZE) break;
  }
  return deleted;
}

/**
 * Prune terminal (`completed` / `failed`) database history rows according to
 * `download.historyRetentionDays`, `download.failedRetentionDays`, and
 * `download.historyMaxEntries`.
 *
 * Uses bounded SQL `LIMIT`/`OFFSET` batch deletion (zero full-table RAM load) and
 * works identically on SQLite and PostgreSQL. Strictly DB-only: never deletes files
 * on disk and never touches active queue rows.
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

  const [retentionDays, failedRetentionDays, maxEntries] = await productSettingsContext.exit(
    async () => {
      const rawDays = configuredSetting(
        "download.historyRetentionDays",
        await getSetting("download.historyRetentionDays")
      );
      const rawFailedDays = configuredSetting(
        "download.failedRetentionDays",
        await getSetting("download.failedRetentionDays")
      );
      const rawMax = configuredSetting(
        "download.historyMaxEntries",
        await getSetting("download.historyMaxEntries")
      );
      return [Number(rawDays), Number(rawFailedDays), Number(rawMax)] as const;
    }
  );

  if (retentionDays <= 0 && failedRetentionDays <= 0 && maxEntries <= 0) {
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

    // Separate failed-job retention overrides only failed rows; 0 inherits general historyRetentionDays.
    const completedDays = retentionDays > 0 ? retentionDays : 0;
    const failedDays =
      failedRetentionDays > 0 ? failedRetentionDays : retentionDays > 0 ? retentionDays : 0;

    if (completedDays > 0 && completedDays === failedDays) {
      deletedByAge += await pruneExpiredByStatus(lease, ["completed", "failed"], completedDays);
    } else {
      if (completedDays > 0) {
        deletedByAge += await pruneExpiredByStatus(lease, ["completed"], completedDays);
      }
      if (failedDays > 0) {
        deletedByAge += await pruneExpiredByStatus(lease, ["failed"], failedDays);
      }
    }

    if (maxEntries > 0) {
      // Delete overflow rows strictly in bounded SQL OFFSET batches (O(DELETE_BATCH_SIZE) RAM)
      // with identical COALESCE(completedAt, createdAt) DESC, id DESC ordering on SQLite & PG.
      while (true) {
        const batchDeleted = await lease.mutate(async (tx) => {
          const overflow = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT "id"
            FROM "Download"
            WHERE "status" IN ('completed', 'failed')
            ORDER BY COALESCE("completedAt", "createdAt") DESC, "id" DESC
            LIMIT ${DELETE_BATCH_SIZE} OFFSET ${maxEntries}
          `;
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
