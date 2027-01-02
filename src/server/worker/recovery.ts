import * as fs from "fs/promises";
import * as path from "path";
import { prisma } from "@/lib/db";
import { assertWritesEnabled } from "@/lib/write-gate";
import {
  getDownloadBasePath,
  jobDirectoryName,
  publicDownloadCategory,
  validateCategory,
  validateReleaseTitle,
} from "@/lib/download-paths";
import { getDownloadTempPath as resolveEnvDownloadTempPath } from "@/lib/env";
import { createJobSpec, readPersistedJobSpec, serializeJobSpec } from "@/lib/job-spec";
import { describeError, logger } from "@/lib/logger";
import { emitQueueUpdated } from "@/lib/live-events";
import { notifyDownloadFailed, notifyRestartRecovery } from "@/lib/notifications";
import { getBooleanSetting } from "@/lib/settings";
import { downloadSource, downloadSourceFamilies } from "@/transports/dispatch";
import type { JobSpec } from "@/types/provider";
import {
  getDownloadWorkerState,
  isQueuePaused,
  isQueuePausedHydrated,
  QUEUE_PAUSED_CONFIG_KEY,
  setQueuePaused,
} from "../download-worker-state";
import { acquireWorkerLease, type WorkerLease } from "../worker-lease";

export const runtime = getDownloadWorkerState();

export async function getDownloadTempPath(): Promise<string> {
  const basePath = await getDownloadBasePath();
  return resolveEnvDownloadTempPath(basePath);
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

const MAX_AUTO_RESTART_ATTEMPTS = 1;

async function cleanStagingTree(dirPath: string, depth: number): Promise<boolean> {
  if (depth < 0) return false;
  let stat;
  try {
    stat = await fs.lstat(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) return false;
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (!(await cleanStagingTree(entryPath, depth - 1))) return false;
    } else if (entry.isFile()) {
      try {
        await fs.unlink(entryPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      }
    } else {
      return false;
    }
  }
  try {
    await fs.rmdir(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  return true;
}

async function cleanStagingDirectoryForRequeue(
  tempRoot: string,
  tempJobDir: string
): Promise<boolean> {
  const resolvedRoot = path.resolve(tempRoot);
  const resolvedJob = path.resolve(tempJobDir);
  const relative = path.relative(resolvedRoot, resolvedJob);
  if (
    !relative ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    relative.includes(path.sep)
  ) {
    return false;
  }
  try {
    let rootStat;
    try {
      rootStat = await fs.lstat(resolvedRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      return false;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
    const rootReal = await fs.realpath(resolvedRoot);

    let jobStat;
    try {
      jobStat = await fs.lstat(resolvedJob);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      return false;
    }
    if (jobStat.isSymbolicLink() || !jobStat.isDirectory()) return false;
    const jobReal = await fs.realpath(resolvedJob);
    if (path.dirname(jobReal) !== rootReal || path.basename(jobReal) !== relative) {
      return false;
    }

    return await cleanStagingTree(jobReal, 4);
  } catch (error) {
    logger.warn("Download", "Could not clean staging directory before automatic restart retry", {
      ...describeError(error),
    });
    return false;
  }
}

/** Recovery is legal only after exclusive acquisition; a busy owner is untouched. */
export async function recoverInterruptedDownloads(owned?: WorkerLease): Promise<number> {
  assertWritesEnabled();
  const lease = owned ?? (await acquireWorkerLease());
  if (!lease) return 0;
  try {
    let autoRetry = false;
    try {
      autoRetry = await getBooleanSetting("download.autoRetryOnRestart");
    } catch (error) {
      logger.warn(
        "Download",
        "Invalid download.autoRetryOnRestart setting; falling back to fail-closed recovery",
        describeError(error)
      );
    }

    if (!autoRetry) {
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
      if (result.count > 0) {
        emitQueueUpdated("recovered");
        void notifyRestartRecovery({ count: result.count, requeued: 0, failed: result.count });
      }
      return result.count;
    }

    lease.checkTransfer();
    const interrupted = await prisma.download.findMany({
      where: { status: { in: ["downloading", "converting"] } },
      orderBy: [{ priority: "desc" }, { createdAt: "asc" }, { id: "asc" }],
    });
    if (interrupted.length === 0) return 0;

    const downloadTempPath = await getDownloadTempPath().catch(() => null);
    const toRequeue: Array<{ id: string; mediaExpectations: string }> = [];
    const toFail: Array<{ id: string; exhausted: boolean }> = [];

    for (const row of interrupted) {
      let spec: JobSpec;
      try {
        spec =
          readPersistedJobSpec(row.mediaExpectations, row.url) ?? createJobSpec({ url: row.url });
        // Ensure transport, category, and title remain valid before requeuing.
        downloadSource(row.url, spec);
        validateCategory(publicDownloadCategory(row.category));
        validateReleaseTitle(row.title);
      } catch {
        toFail.push({ id: row.id, exhausted: false });
        continue;
      }

      const attempts = spec.restartAttempts ?? 0;
      if (attempts >= MAX_AUTO_RESTART_ATTEMPTS) {
        toFail.push({ id: row.id, exhausted: true });
        continue;
      }

      if (!downloadTempPath) {
        toFail.push({ id: row.id, exhausted: false });
        continue;
      }

      let tempJobDir: string;
      try {
        tempJobDir = path.join(downloadTempPath, jobDirectoryName(row.title, row.id));
      } catch {
        toFail.push({ id: row.id, exhausted: false });
        continue;
      }

      // Re-verify exclusive lease ownership before touching the filesystem so a stale
      // worker can never delete a new owner's live staging directory.
      lease.checkTransfer();
      const cleaned = await cleanStagingDirectoryForRequeue(downloadTempPath, tempJobDir);
      if (!cleaned) {
        toFail.push({ id: row.id, exhausted: false });
        continue;
      }

      toRequeue.push({
        id: row.id,
        mediaExpectations: serializeJobSpec({ ...spec, restartAttempts: attempts + 1 }),
      });
    }

    const { requeuedCount, failedCount } = await lease.mutate(async (tx) => {
      let requeued = 0;
      let failed = 0;
      for (const item of toRequeue) {
        const res = await tx.download.updateMany({
          where: { id: item.id, status: { in: ["downloading", "converting"] } },
          data: {
            status: "queued",
            progress: 0,
            downloadedBytes: BigInt(0),
            speed: BigInt(0),
            error: null,
            completedAt: null,
            mediaExpectations: item.mediaExpectations,
          },
        });
        requeued += res.count;
      }
      const now = new Date();
      for (const item of toFail) {
        const res = await tx.download.updateMany({
          where: { id: item.id, status: { in: ["downloading", "converting"] } },
          data: {
            status: "failed",
            error: item.exhausted
              ? "Interrupted by server restart after automatic retry; retry manually"
              : "Interrupted by server restart; retry this job",
            completedAt: now,
          },
        });
        failed += res.count;
      }
      return { requeuedCount: requeued, failedCount: failed };
    });

    const total = requeuedCount + failedCount;
    if (total > 0) {
      emitQueueUpdated("recovered");
      logger.info("Download", "Recovered interrupted downloads after restart", {
        requeued: requeuedCount,
        failed: failedCount,
      });
      void notifyRestartRecovery({ count: total, requeued: requeuedCount, failed: failedCount });
    }
    return total;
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
