import * as fs from "fs/promises";
import * as path from "path";
import { prisma } from "@/lib/db";
import { assertWritesEnabled } from "@/lib/write-gate";
import { getDownloadBasePath } from "@/lib/download-paths";
import { describeError, logger } from "@/lib/logger";
import { emitQueueUpdated } from "@/lib/live-events";
import { notifyDownloadFailed } from "@/lib/notifications";
import { downloadSourceFamilies } from "@/transports/dispatch";
import {
  getDownloadWorkerState,
  isQueuePaused,
  isQueuePausedHydrated,
  QUEUE_PAUSED_CONFIG_KEY,
  setQueuePaused,
} from "../download-worker-state";
import { acquireWorkerLease, type WorkerLease } from "../worker-lease";

export const runtime = getDownloadWorkerState();

/** Register the supervisor's delayed recovery scheduler to keep job-runner acyclic. */
export function registerQueueRecoveryScheduler(scheduler: () => void): void {
  runtime.scheduleQueueRecovery = scheduler;
}

export function triggerQueueRecovery(): void {
  runtime.scheduleQueueRecovery?.();
}

export async function getDownloadTempPath(): Promise<string> {
  const basePath = await getDownloadBasePath();
  return process.env.DOWNLOAD_TEMP_PATH || path.join(basePath, "incomplete");
}

/** Clamp and round progress fields at the DB boundary so Int/BigInt writes never fail on floats. */
export function sanitizeProgressUpdate(
  progress: number,
  downloadedBytes: number,
  totalBytes: number,
  speed: number
): { progress: number; downloadedBytes: bigint; totalSize: bigint; speed: bigint } {
  const safeInt = (value: number): bigint => {
    if (!Number.isFinite(value) || value <= 0) return BigInt(0);
    const rounded = Math.round(value);
    return Number.isSafeInteger(rounded) ? BigInt(rounded) : BigInt(0);
  };
  const clampedProgress = Number.isFinite(progress)
    ? Math.min(100, Math.max(0, Math.round(progress)))
    : 0;
  return {
    progress: clampedProgress,
    downloadedBytes: safeInt(downloadedBytes),
    totalSize: safeInt(totalBytes),
    speed: safeInt(speed),
  };
}

/** Closed observation, never exposing lease owner/fence or database values. */
export function getWorkerRuntimeState() {
  return {
    state:
      runtime.pendingFailures.size > 0 ||
      runtime.recoveryTimer ||
      (runtime.queuePaused && !runtime.processingPromise && !runtime.directWork.size) ||
      (runtime.drainRequested && !runtime.processingPromise && !runtime.directWork.size)
        ? "paused"
        : runtime.processingPromise || runtime.directWork.size
          ? "draining"
          : "idle",
    queuePaused: runtime.queuePaused,
    configuredConcurrency: Object.values(runtime.workerLimits).reduce(
      (sum, value) => sum + value,
      0
    ),
    workerLimits: { ...runtime.workerLimits },
    drainRequested: runtime.drainRequested,
    sourceWorkers: Object.fromEntries(
      downloadSourceFamilies.map((family) => [
        family,
        runtime.sourceWorkers.has(family) ? "busy" : "idle",
      ])
    ),
    exclusiveOwnership: runtime.activeLease
      ? runtime.activeLease.ownershipLost
        ? "lost"
        : "held"
      : runtime.ownershipState,
  };
}

/** Recovery is legal only after exclusive acquisition; a busy owner is untouched. */
export async function recoverInterruptedDownloads(owned?: WorkerLease): Promise<number> {
  assertWritesEnabled();
  const lease = owned ?? (await acquireWorkerLease());
  if (!lease) return 0;
  try {
    const result = await lease.mutate((tx) =>
      tx.download.updateMany({
        where: { status: { in: ["downloading", "converting"] } },
        data: {
          status: "failed",
          error: "Interrupted by server restart; retry this job",
          completedAt: new Date(),
        },
      })
    );
    return result.count;
  } finally {
    if (!owned) await lease.release();
  }
}

/**
 * Hydrate the process-local global queue pause flag from durable Config storage.
 * Performs a pure read (zero writes) so read-only/maintenance deployments stay safe.
 */
export async function hydrateQueuePausedFromDb(): Promise<boolean> {
  if (isQueuePausedHydrated()) return isQueuePaused();
  const row = await prisma.config.findUnique({
    where: { key: QUEUE_PAUSED_CONFIG_KEY },
    select: { value: true },
  });
  const paused = row?.value === "true";
  // Preserve a concurrent in-process toggle that arrived while the DB read was in flight.
  if (!isQueuePausedHydrated()) {
    setQueuePaused(paused);
  }
  return isQueuePaused();
}

export async function cleanupCancelledStagingDir(tempJobDir: string | null): Promise<void> {
  if (!tempJobDir) return;
  try {
    const entries = await fs.readdir(tempJobDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) {
        await fs.unlink(path.join(tempJobDir, entry.name)).catch(() => {});
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.warn("Download", "Could not clean staging files after cancellation", {
        ...describeError(error),
      });
    }
  }
}

export async function markAsFailed(
  downloadId: string,
  error: string,
  lease: WorkerLease
): Promise<void> {
  runtime.pendingFailures.set(downloadId, error);
  // A lost transaction acknowledgement is not proof of rollback. Preserve an
  // already durable terminal row instead of overwriting a verified completion.
  const row = await prisma.download.findUnique({ where: { id: downloadId } });
  if (!row || ["completed", "failed"].includes(row.status)) {
    runtime.pendingFailures.delete(downloadId);
    return;
  }
  await lease.mutate((tx) =>
    tx.download.update({
      where: { id: downloadId },
      data: {
        status: "failed",
        error,
        completedAt: new Date(),
      },
    })
  );
  runtime.pendingFailures.delete(downloadId);
  emitQueueUpdated("failed");
  void notifyDownloadFailed({
    title: row.title,
    category: row.category,
    error,
  });
}
