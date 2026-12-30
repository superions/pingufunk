import * as fs from "fs/promises";
import * as path from "path";
import { prisma } from "@/lib/db";
import { assertWritesEnabled } from "@/lib/write-gate";
import { getDownloadBasePath, jobDirectoryName } from "@/lib/download-paths";
import { getDownloadTempPath as resolveEnvDownloadTempPath } from "@/lib/env";
import { describeError, logger } from "@/lib/logger";
import { emitQueueUpdated } from "@/lib/live-events";
import { notifyDownloadFailed } from "@/lib/notifications";
import { productSettingsContext } from "@/lib/product-settings-context";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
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

const INTERRUPTED_ERROR_MESSAGE = "Interrupted by server restart; retry this job";
const MAX_STAGING_CLEANUP_DEPTH = 4;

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
      (runtime.queuePaused && !runtime.processingPromise) ||
      (runtime.drainRequested && !runtime.processingPromise)
        ? "paused"
        : runtime.processingPromise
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

/**
 * Recovery is legal only after exclusive acquisition; a busy owner is untouched.
 * Marks interrupted `downloading`/`converting` rows as `failed`, emits an SSE update,
 * and triggers failure notifications while leaving staging directories untouched.
 */
export async function recoverInterruptedDownloads(owned?: WorkerLease): Promise<number> {
  assertWritesEnabled();
  const lease = owned ?? (await acquireWorkerLease());
  if (!lease) return 0;
  try {
    const recovered = await lease.mutate(async (tx) => {
      const rows = await tx.download.findMany({
        where: { status: { in: ["downloading", "converting"] } },
        select: { id: true, title: true, category: true },
      });
      if (rows.length === 0) return [];
      await tx.download.updateMany({
        where: {
          id: { in: rows.map((row) => row.id) },
          status: { in: ["downloading", "converting"] },
        },
        data: {
          status: "failed",
          error: INTERRUPTED_ERROR_MESSAGE,
          speed: BigInt(0),
          nextRetryAt: null,
          completedAt: new Date(),
        },
      });
      return rows;
    });
    if (recovered.length > 0) {
      let preserveStaging = true;
      try {
        preserveStaging =
          (await productSettingsContext.exit(() =>
            getSetting("download.resumeAcrossRestarts").then((raw) =>
              configuredSetting("download.resumeAcrossRestarts", raw)
            )
          )) !== "false";
      } catch {
        preserveStaging = true;
      }
      if (!preserveStaging) {
        const tempRoot = await getDownloadTempPath().catch(() => null);
        if (tempRoot) {
          for (const row of recovered) {
            try {
              const tempJobDir = path.join(tempRoot, jobDirectoryName(row.title, row.id));
              await removeStagingDirContents(tempJobDir, true);
            } catch {
              /* Best-effort cleanup for invalid legacy titles. */
            }
          }
        }
      }
      emitQueueUpdated("recovered");
      for (const row of recovered) {
        void notifyDownloadFailed({
          title: row.title,
          category: row.category,
          error: INTERRUPTED_ERROR_MESSAGE,
        });
      }
    }
    return recovered.length;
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

/**
 * Recursively clean files and nested staging subdirectories (e.g. `.audio-language-*`)
 * inside a job-owned temporary directory without ever following symlinks.
 */
export async function removeStagingDirContents(rootDir: string, removeRoot = false): Promise<void> {
  const resolvedRoot = path.resolve(rootDir);
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_STAGING_CLEANUP_DEPTH) return;
    let stat;
    try {
      stat = await fs.lstat(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.resolve(dir, entry.name);
      const rel = path.relative(resolvedRoot, fullPath);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
        await fs.rmdir(fullPath).catch(() => {});
      } else if (entry.isFile()) {
        await fs.unlink(fullPath).catch(() => {});
      }
    }
  };
  await walk(resolvedRoot, 0);
  if (removeRoot) {
    await fs.rmdir(resolvedRoot).catch(() => {});
  }
}

export async function cleanupCancelledStagingDir(tempJobDir: string | null): Promise<void> {
  if (!tempJobDir) return;
  try {
    await removeStagingDirContents(tempJobDir, false);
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
  const updated = await lease.mutate((tx) =>
    tx.download.updateMany({
      where: { id: downloadId, status: { notIn: ["completed", "failed"] } },
      data: {
        status: "failed",
        error,
        speed: BigInt(0),
        nextRetryAt: null,
        completedAt: new Date(),
      },
    })
  );
  runtime.pendingFailures.delete(downloadId);
  if (updated.count === 0) return;
  emitQueueUpdated("failed");
  void notifyDownloadFailed({
    title: row.title,
    category: row.category,
    error,
  });
}
