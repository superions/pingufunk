import { prisma } from "@/lib/db";
import {
  cancelActiveDownload,
  getDownloadWorkerState,
  isQueuePaused,
  isQueuePausedHydrated,
  QUEUE_PAUSED_CONFIG_KEY,
  setQueuePaused,
} from "./download-worker-state";
export { cancelActiveDownload, isQueuePaused, setQueuePaused };
import { configuredSetting, DOWNLOAD_WORKER_SETTINGS } from "@/lib/settings-schema";
import { productSettingsContext } from "@/lib/product-settings-context";
import { acquireWorkerLease, WorkerOwnershipError, type WorkerLease } from "./worker-lease";
import { assertWritesEnabled, writesEnabled } from "@/lib/write-gate";
import { isMkvConversionEnabled, isSubtitlesEnabled, getSetting } from "@/lib/settings";
import { readPersistedJobSpec } from "@/lib/job-spec";
import { assertSufficientDiskSpace } from "./disk-space";
import { buildSidecarSubtitleFilenames, stageSubtitlesForDownload } from "./subtitles";
import { recordDecision } from "./decision-diagnostics";
import {
  transferSource,
  downloadSource,
  downloadSourceFamilies,
  downloadWorkerFamily,
} from "@/transports/dispatch";
import {
  assertNewOutputPath,
  categoryDirectory,
  ensureOwnedDirectory,
  getDownloadBasePath,
  jobDirectoryName,
  publicDownloadCategory,
  safeReleaseName,
} from "@/lib/download-paths";
import * as fs from "fs/promises";
import { createHash } from "node:crypto";
import * as path from "path";
import { SourceDownloadError } from "./download-failure";
import { completeDownload, moveIntoJobDir } from "./download-completion";
import { correctAudioLanguage } from "./audio-language";
import { describeError, logger } from "@/lib/logger";
import { emitQueueUpdated } from "@/lib/live-events";
import { recordActivity } from "./activity-log";

async function getDownloadTempPath(): Promise<string> {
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

const runtime = getDownloadWorkerState();

/** One delayed wakeup reconciles durable outcomes; it never re-enqueues a job. */
function scheduleQueueRecovery(): void {
  if (runtime.shuttingDown || runtime.drainRequested || !writesEnabled() || runtime.recoveryTimer)
    return;
  runtime.recoveryTimer = setTimeout(() => {
    runtime.recoveryTimer = undefined;
    if (runtime.shuttingDown || runtime.drainRequested || !writesEnabled()) return;
    void startDownloadProcessing().catch((error) => {
      logger.error("Download", "Queue recovery deferred; will reconcile again", {
        ...describeError(error),
      });
    });
  }, 30_000);
  runtime.recoveryTimer.unref();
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

export async function startDownloadProcessing(): Promise<void> {
  assertWritesEnabled();
  if (runtime.shuttingDown) throw new Error("Worker is shutting down");
  await hydrateQueuePausedFromDb();
  // Admissions stay durable while an operator waits for existing transfers.
  // Only the new process after rollout may schedule those queued jobs again.
  if (runtime.drainRequested || runtime.queuePaused) return;
  if (runtime.processingPromise) {
    // A new queue row can arrive just after the last empty poll. Run one
    // additional pass after the current drain rather than losing that wakeup.
    runtime.rerunRequested = true;
    return runtime.processingPromise;
  }
  clearTimeout(runtime.recoveryTimer);
  runtime.recoveryTimer = undefined;

  runtime.processingPromise = (async () => {
    try {
      do {
        runtime.rerunRequested = false;
        await processQueue();
      } while (runtime.rerunRequested && !runtime.drainRequested && !runtime.shuttingDown);
    } catch (error) {
      // Wake the same fenced drain after a transient failure, not the failed
      // transfer. It rereads terminal outcomes before advancing existing queued
      // jobs. No enqueue or automatic retransmission is performed here.
      scheduleQueueRecovery();
      throw error;
    } finally {
      runtime.processingPromise = null;
    }
  })();
  return runtime.processingPromise;
}

async function processQueue(): Promise<void> {
  let lease: WorkerLease | null = null;
  while (!runtime.shuttingDown && !runtime.drainRequested && !lease) {
    lease = await acquireWorkerLease();
    if (!lease) {
      runtime.ownershipState = "waiting";
      if (!(await prisma.download.findFirst({ where: { status: "queued" }, select: { id: true } })))
        return;
      // Waiting follows only a proved busy lease, never an ambiguous DB mutation.
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  if (!lease) return;
  runtime.activeLease = lease;
  runtime.ownershipState = "held";
  const active = new Map<string, { family: string; work: Promise<void> }>();
  const finished: Array<{ id: string; family: string; failed: boolean; error?: unknown }> = [];
  let wake: (() => void) | undefined;
  try {
    for (const [id, error] of runtime.pendingFailures) {
      const row = await prisma.download.findUnique({ where: { id } });
      if (row && ["queued", "downloading", "converting"].includes(row.status))
        await markAsFailed(id, error, lease);
      else runtime.pendingFailures.delete(id);
    }
    await recoverInterruptedDownloads(lease);
    while (!runtime.shuttingDown) {
      lease.checkTransfer();
      // Scan past a busy source's backlog: a slow YouTube transfer must never
      // occupy the Mediathek worker. FIFO remains stable within each source.
      let cursor: string | undefined;
      runtime.workerLimits = Object.fromEntries(
        await productSettingsContext.exit(() =>
          Promise.all(
            Object.entries(DOWNLOAD_WORKER_SETTINGS).map(async ([family, key]) => [
              family,
              Number(configuredSetting(key, await getSetting(key))),
            ])
          )
        )
      );
      const available = new Map(
        downloadSourceFamilies.map((family) => [
          family,
          Math.max(
            0,
            runtime.workerLimits[family] -
              [...active.values()].filter((entry) => entry.family === family).length
          ),
        ])
      );
      while (
        [...available.values()].some((slots) => slots > 0) &&
        !runtime.shuttingDown &&
        !runtime.drainRequested &&
        !runtime.queuePaused
      ) {
        const queued = await prisma.download.findMany({
          where: { status: "queued" },
          orderBy: [{ priority: "desc" }, { createdAt: "asc" }, { id: "asc" }],
          take: 100,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        for (const job of queued) {
          if (runtime.drainRequested || runtime.shuttingDown || runtime.queuePaused) break;
          // Admission precedes the asynchronous status write. A subsequent scan
          // must not start the same still-queued row a second time.
          if (active.has(job.id) || runtime.cancelledJobs.has(job.id)) continue;
          const family = downloadWorkerFamily(job.url, job.mediaExpectations);
          const slots = available.get(family) ?? 0;
          if (slots <= 0) continue;
          available.set(family, slots - 1);
          runtime.sourceWorkers.add(family);
          const work = processOwnedDownload(job.id, lease, family);
          // Keep settled failures observed until every transfer has drained.
          // No lease release or startup recovery while any transfer is alive.
          active.set(job.id, { family, work });
          void work.then(
            () => {
              finished.push({ id: job.id, family, failed: false });
              wake?.();
            },
            (error: unknown) => {
              finished.push({ id: job.id, family, failed: true, error });
              wake?.();
            }
          );
        }
        if (queued.length < 100) break;
        cursor = queued.at(-1)!.id;
      }
      if (!active.size) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!finished.length)
          await new Promise<void>((resolve) => {
            // One completion handler per transfer; repeated polls must not attach
            // unbounded Promise.race listeners to a long-running source download.
            wake = resolve;
            timer = setTimeout(resolve, 1000);
          });
        for (const result of finished.splice(0)) {
          if (result.failed) throw result.error;
          active.delete(result.id);
          if (![...active.values()].some((entry) => entry.family === result.family))
            runtime.sourceWorkers.delete(result.family);
        }
      } finally {
        wake = undefined;
        clearTimeout(timer);
      }
    }
  } finally {
    if (active.size) lease.abort();
    await Promise.allSettled([...active.values()].map((entry) => entry.work));
    runtime.sourceWorkers.clear();
    // Transfers/children have settled before ownership can pass to another process.
    try {
      await lease.release();
    } finally {
      runtime.activeLease = null;
      runtime.ownershipState = "idle";
    }
  }
}

/** Stop scheduling, finish both owned transfers and release their fence.
 * Unlike shutdown, this leaves partial files, media children and the HTTP app
 * alive. No automatic resume: the operator must observe idle before rollout.
 */
export async function drainDownloadProcessing(): Promise<void> {
  runtime.drainRequested = true;
  clearTimeout(runtime.recoveryTimer);
  runtime.recoveryTimer = undefined;
  await runtime.processingPromise;
  await Promise.all(runtime.directWork);
}

/** Stop scheduling and abort only this process's transfers; do not re-grab. */
export async function shutdownDownloadProcessing(): Promise<void> {
  runtime.shuttingDown = true;
  clearTimeout(runtime.recoveryTimer);
  runtime.recoveryTimer = undefined;
  runtime.activeLease?.abort();
  await runtime.processingPromise;
  await Promise.all(runtime.directWork);
}

/** The app composes background cleanup; the queue never needs source-specific shutdown branches. */
export function installWorkerShutdownHandlers(stopBackground?: () => Promise<void>): void {
  if (runtime.shutdownHandlersInstalled) return;
  runtime.shutdownHandlersInstalled = true;
  // SIGTERM retains bounded cancellation. A planned update first requests this
  // non-aborting drain and waits for idle; it must not sacrifice active bytes.
  process.on("SIGUSR2", () => {
    void drainDownloadProcessing().catch(() => {
      console.error("[Download] Planned drain failed; inspect durable state before rollout");
    });
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      // This exact process owns the worker and tools. If persistence is unavailable,
      // leave expiry/recovery to the next owner instead of pretending a release.
      const limit = setTimeout(() => process.exit(1), 12_000);
      void Promise.all([shutdownDownloadProcessing(), stopBackground?.()])
        .then(async () => {
          await prisma.$disconnect();
          clearTimeout(limit);
          process.exit(signal === "SIGINT" ? 130 : 143);
        })
        .catch(() => {
          clearTimeout(limit);
          process.exit(1);
        });
    });
}

async function processDownload(downloadId: string): Promise<void> {
  assertWritesEnabled();
  const work = executeSingleDownload(downloadId);
  runtime.directWork.add(work);
  try {
    await work;
  } catch (error) {
    if (runtime.pendingFailures.size) scheduleQueueRecovery();
    throw error;
  } finally {
    runtime.directWork.delete(work);
  }
}

async function executeSingleDownload(downloadId: string): Promise<void> {
  assertWritesEnabled();
  await runtime.semaphore.acquire();
  let lease: WorkerLease | null = null;
  try {
    if (runtime.shuttingDown) throw new Error("Worker is shutting down");
    if (runtime.drainRequested) throw new Error("Worker is draining for planned update");
    lease = await acquireWorkerLease();
    if (!lease) throw new WorkerOwnershipError();
    runtime.activeLease = lease;
    await recoverInterruptedDownloads(lease);
    await processOwnedDownload(downloadId, lease);
  } finally {
    try {
      await lease?.release();
    } finally {
      if (runtime.activeLease === lease) runtime.activeLease = null;
      runtime.semaphore.release();
    }
  }
}

async function cleanupCancelledStagingDir(tempJobDir: string | null): Promise<void> {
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

async function processOwnedDownload(
  downloadId: string,
  lease: WorkerLease,
  family?: string
): Promise<void> {
  lease.checkTransfer();
  if (runtime.cancelledJobs.has(downloadId)) {
    runtime.cancelledJobs.delete(downloadId);
    return;
  }

  const jobController = new AbortController();
  const jobSignal = AbortSignal.any([lease.signal, jobController.signal]);
  runtime.activeControllers.set(downloadId, jobController);

  const run = (async () => {
    const startTime = Date.now();
    let tempJobDir: string | null = null;
    let completeJobDir: string | null = null;
    let failureMessage = "Download processing failed";

    const isCancelled = () => jobController.signal.aborted || runtime.cancelledJobs.has(downloadId);

    try {
      // Get download info
      const download = await prisma.download.findUnique({
        where: { id: downloadId },
      });

      if (!download || download.status !== "queued" || isCancelled()) {
        return;
      }
      const expectations = readPersistedJobSpec(download.mediaExpectations, download.url);
      const source = downloadSource(download.url, expectations);
      if (family && source.family !== family)
        throw new SourceDownloadError("Queued source changed before transfer");

      console.log(`[Download] Starting: ${download.title}`);

      // Mark as downloading (conditional on still queued so concurrent pause/delete wins cleanly)
      const claimed = await lease.mutate((tx) =>
        tx.download.updateMany({
          where: { id: downloadId, status: "queued" },
          data: { status: "downloading" },
        })
      );
      if (claimed.count === 0 || isCancelled()) return;
      emitQueueUpdated("downloading");

      // A job owns both staging and completed output, even if another job has
      // the same public release title or a consumer removes an imported folder.
      const downloadBasePath = await getDownloadBasePath();
      const downloadTempPath = await getDownloadTempPath();
      const categoryDir = categoryDirectory(
        downloadBasePath,
        publicDownloadCategory(download.category)
      );
      const jobDirName = jobDirectoryName(download.title, download.id);
      tempJobDir = path.join(downloadTempPath, jobDirName);
      completeJobDir = path.join(categoryDir, jobDirName);
      const filename = safeReleaseName(download.title);
      await ensureOwnedDirectory(downloadTempPath, tempJobDir);
      await ensureOwnedDirectory(downloadBasePath, categoryDir);
      await ensureOwnedDirectory(categoryDir, completeJobDir);

      // Fail closed before starting the HTTP/HLS transfer if free disk space is insufficient.
      const expectedDiskBytes = Number(download.totalSize > 0 ? download.totalSize : download.size);
      await assertSufficientDiskSpace([downloadTempPath, downloadBasePath], expectedDiskBytes);

      let selectedContainer: Promise<"mkv" | "mp4"> | undefined;
      const getContainer = () =>
        (selectedContainer ??= isMkvConversionEnabled().then((enabled) =>
          enabled ? ("mkv" as const) : ("mp4" as const)
        ));
      // The validated durable payload selects its source; the worker stays source-agnostic.
      let lastProgressErrorLogAt = 0;
      const artifact = await transferSource(source, {
        stagingDirectory: tempJobDir,
        filename,
        getContainer,
        expectations,
        signal: jobSignal,
        onProgress: async (progress, downloadedBytes, totalBytes, speed) => {
          if (lease.ownershipLost || jobSignal.aborted || isCancelled()) return;
          const data = sanitizeProgressUpdate(progress, downloadedBytes, totalBytes, speed);
          try {
            await lease.mutate((tx) =>
              tx.download.updateMany({
                where: { id: downloadId, status: { in: ["downloading", "converting"] } },
                data,
              })
            );
            emitQueueUpdated("progress");
          } catch (error) {
            // Never abort an active transfer for a transient progress DB write failure.
            const now = Date.now();
            if (now - lastProgressErrorLogAt >= 10_000) {
              lastProgressErrorLogAt = now;
              logger.warn("Download", "Transient progress write failed; continuing transfer", {
                jobId: downloadId,
                ...describeError(error),
              });
            }
          }
        },
      });
      if (isCancelled()) {
        await cleanupCancelledStagingDir(tempJobDir);
        return;
      }
      lease.checkTransfer();
      let stagedPath = artifact.path;
      let extension = artifact.extension;
      let convertedInput: string | undefined;

      // Resolve and stage optional subtitles token-free from SourceEnrichment / CatalogueStore.
      const includeSubtitles = await isSubtitlesEnabled();
      const stagedSubtitles = includeSubtitles
        ? await stageSubtitlesForDownload(download.url, tempJobDir, filename, jobSignal)
        : [];
      if (isCancelled()) {
        await cleanupCancelledStagingDir(tempJobDir);
        return;
      }

      if (extension.toLowerCase() === ".mp4" && (await getContainer()) === "mkv") {
        const convertedPath = path.join(tempJobDir, `${filename}.mkv`);
        await assertNewOutputPath(convertedPath);
        if (isCancelled()) {
          await cleanupCancelledStagingDir(tempJobDir);
          return;
        }
        lease.checkTransfer();
        const markedConverting = await lease.mutate((tx) =>
          tx.download.updateMany({
            where: { id: downloadId, status: "downloading" },
            data: { status: "converting" },
          })
        );
        if (markedConverting.count === 0 || isCancelled()) {
          await cleanupCancelledStagingDir(tempJobDir);
          return;
        }
        emitQueueUpdated("converting");
        const { convertMp4ToMkv } = await import("./ffmpeg");
        let conversion = await convertMp4ToMkv(
          stagedPath,
          convertedPath,
          undefined,
          jobSignal,
          stagedSubtitles
        );
        // If muxing optional subtitles failed, fall back cleanly to video+audio MKV without losing the video.
        if (!conversion.success && stagedSubtitles.length > 0 && !isCancelled()) {
          logger.warn(
            "Subtitles",
            "MKV subtitle mux failed; retrying MKV conversion without subtitles",
            {
              jobId: downloadId,
            }
          );
          await fs.unlink(convertedPath).catch(() => {});
          conversion = await convertMp4ToMkv(stagedPath, convertedPath, undefined, jobSignal, []);
        }
        if (isCancelled()) {
          await cleanupCancelledStagingDir(tempJobDir);
          return;
        }
        if (!conversion.success) {
          await fs.unlink(stagedPath).catch(() => {});
          await markAsFailed(downloadId, conversion.error || "Conversion failed", lease);
          return;
        }
        convertedInput = stagedPath;
        stagedPath = convertedPath;
        extension = ".mkv";
      } else if (extension.toLowerCase() === ".mkv" && stagedSubtitles.length > 0) {
        const muxedPath = path.join(tempJobDir, `.${filename}.submux.mkv`);
        const { muxSubtitlesIntoMkv } = await import("./ffmpeg");
        const muxed = await muxSubtitlesIntoMkv(stagedPath, muxedPath, stagedSubtitles, jobSignal);
        if (muxed.success) {
          await fs.unlink(stagedPath).catch(() => {});
          await fs.rename(muxedPath, stagedPath);
        } else {
          await fs.unlink(muxedPath).catch(() => {});
          logger.warn("Subtitles", "Optional MKV subtitle mux failed; keeping video unchanged", {
            jobId: downloadId,
          });
        }
      }

      if (isCancelled()) {
        await cleanupCancelledStagingDir(tempJobDir);
        return;
      }
      await correctAudioLanguage(
        stagedPath,
        tempJobDir,
        download.url,
        expectations,
        lease,
        jobSignal
      );
      if (isCancelled()) {
        await cleanupCancelledStagingDir(tempJobDir);
        return;
      }

      // Every backend converges on the same owned move and completion path.
      const finalPath = path.join(completeJobDir, filename + extension);
      lease.checkTransfer();
      await moveIntoJobDir(
        stagedPath,
        finalPath,
        tempJobDir,
        downloadBasePath,
        categoryDir,
        completeJobDir
      );
      // Sidecar SRT placement when MKV conversion is disabled; clean up staged SRTs after MKV muxing.
      if (extension.toLowerCase() === ".mp4" && stagedSubtitles.length > 0) {
        for (const { track, filename: sidecarName } of buildSidecarSubtitleFilenames(
          filename,
          stagedSubtitles
        )) {
          await moveIntoJobDir(
            track.path,
            path.join(completeJobDir, sidecarName),
            tempJobDir,
            downloadBasePath,
            categoryDir,
            completeJobDir
          ).catch((error) => {
            logger.warn("Subtitles", "Could not move optional sidecar subtitle", {
              jobId: downloadId,
              ...describeError(error),
            });
          });
        }
      } else {
        await Promise.all(stagedSubtitles.map((sub) => fs.unlink(sub.path).catch(() => {})));
      }
      // Retain the original until moving its converted output actually succeeds.
      if (convertedInput) await fs.unlink(convertedInput).catch(() => {});
      const size = await completeDownload(downloadId, finalPath, lease);
      const downloadTime = Math.floor((Date.now() - startTime) / 1000);
      logger.info("Download", "Completed download", {
        jobId: downloadId,
        title: download.title,
        sizeMb: Math.round(size / 1024 / 1024),
        durationSec: downloadTime,
      });
      recordActivity({
        category: "download",
        type: "download.completed",
        target: download.title,
        durationMs: Date.now() - startTime,
        outcome: "ok",
      });
    } catch (error) {
      // Explicit user cancellation must clean staging files and never write a late "failed" row.
      if (isCancelled()) {
        await cleanupCancelledStagingDir(tempJobDir);
        logger.info("Download", "Cancelled active download", { jobId: downloadId });
        return;
      }
      const summary = describeError(error);
      if (error instanceof SourceDownloadError) {
        failureMessage = error.message;
        if (error.transferFailure) {
          recordDecision("transfer", "transfer_failed", "unavailable");
          logger.error("Download", "Transfer failure", {
            jobId: downloadId,
            jobRef: createHash("sha256").update(downloadId).digest("hex").slice(0, 16),
            ...error.transferFailure,
          });
        }
      }
      logger.error("Download", "Error processing download", {
        jobId: downloadId,
        ...summary,
      });
      recordActivity({
        category: "download",
        type: "download.failed",
        target: downloadId,
        durationMs: Date.now() - startTime,
        outcome: "error",
        errorCode: summary.code ?? summary.errorName,
      });
      await markAsFailed(
        downloadId,
        runtime.shuttingDown
          ? "Worker interrupted; retry this job explicitly"
          : (runtime.pendingFailures.get(downloadId) ?? failureMessage),
        lease
      );
    } finally {
      runtime.activeControllers.delete(downloadId);
      runtime.cancelledJobs.delete(downloadId);
      // Remove only empty directories owned by this job. A failed tool's
      // unexpected leftovers remain visible for diagnosis, never swept broadly.
      for (const directory of [tempJobDir, completeJobDir]) {
        if (!directory) continue;
        await fs.rmdir(directory).catch((error: NodeJS.ErrnoException) => {
          if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) {
            console.error("[Download] Could not remove empty job directory");
          }
        });
      }
    }
  })();

  runtime.activeWork.set(downloadId, run);
  try {
    await run;
  } finally {
    if (runtime.activeWork.get(downloadId) === run) {
      runtime.activeWork.delete(downloadId);
    }
  }
}

async function markAsFailed(downloadId: string, error: string, lease: WorkerLease): Promise<void> {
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
}

// Export for use in API routes
export { processDownload };
