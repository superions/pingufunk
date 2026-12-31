import * as fs from "fs/promises";
import { createHash } from "node:crypto";
import * as path from "path";
import { prisma } from "@/lib/db";
import { isMkvConversionEnabled } from "@/lib/settings";
import { readPersistedJobSpec } from "@/lib/job-spec";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import {
  categoryDirectory,
  ensureOwnedDirectory,
  getDownloadBasePath,
  jobDirectoryName,
  publicDownloadCategory,
  safeReleaseName,
} from "@/lib/download-paths";
import { describeError, logger } from "@/lib/logger";
import { emitQueueUpdated } from "@/lib/live-events";
import { recordActivity } from "@/lib/activity-log";
import { notifyDownloadCompleted } from "@/lib/notifications";
import { SourceDownloadError } from "@/lib/download-failure";
import { downloadSource, getTransportDescriptor, transferSource } from "@/transports/dispatch";
import type { CatalogueDownloadMetadata } from "@/catalogue/types";
import type { JobTransport, MkvContainerMetadata } from "@/types/provider";
import type { WorkerLease } from "../worker-lease";
import { releaseDiskSpaceReservation, reserveDiskSpace } from "../disk-space";
import { postprocessAndCompleteDownload } from "./job-postprocess";
import {
  computeRetryBackoffMs,
  isRetryableJobFailure,
  readJobRetryPolicy,
  scheduleJobAutoRetry,
} from "./job-retry";
import {
  cleanupCancelledStagingDir,
  getDownloadTempPath,
  markAsFailed,
  runtime,
  sanitizeProgressUpdate,
} from "./recovery";

class JobCancelledError extends Error {
  constructor() {
    super("Download cancelled");
    this.name = "JobCancelledError";
  }
}

class JobPausedError extends Error {
  constructor() {
    super("Download paused");
    this.name = "JobPausedError";
  }
}

function buildBroadcastDate(catalogueMeta: CatalogueDownloadMetadata | null): string | undefined {
  if (
    !catalogueMeta ||
    !Number.isFinite(catalogueMeta.broadcastAt) ||
    catalogueMeta.broadcastAt <= 0 ||
    catalogueMeta.broadcastAt > 2_147_483_647
  ) {
    return undefined;
  }
  const date = new Date(catalogueMeta.broadcastAt * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : undefined;
}

export async function processOwnedDownload(
  downloadId: string,
  lease: WorkerLease,
  family?: JobTransport
): Promise<void> {
  lease.checkTransfer();
  if (runtime.cancelledJobs.has(downloadId)) {
    runtime.cancelledJobs.delete(downloadId);
    return;
  }
  if (runtime.pausedJobs.has(downloadId)) {
    runtime.pausedJobs.delete(downloadId);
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
    let currentRetryCount = 0;
    const retryPolicy = await readJobRetryPolicy();

    const isPaused = () => runtime.pausedJobs.has(downloadId);
    const isCancelled = () =>
      !isPaused() && (jobController.signal.aborted || runtime.cancelledJobs.has(downloadId));
    const assertNotCancelled = () => {
      if (isPaused()) throw new JobPausedError();
      if (isCancelled()) throw new JobCancelledError();
    };

    try {
      const download = await prisma.download.findUnique({ where: { id: downloadId } });
      if (!download || download.status !== "queued" || isCancelled()) {
        return;
      }
      currentRetryCount = download.retryCount ?? 0;

      const expectations = readPersistedJobSpec(download.mediaExpectations, download.url);
      const source = downloadSource(download.url, expectations);
      const transport = getTransportDescriptor(source.family);
      if (family && source.family !== family) {
        throw new SourceDownloadError("Queued source changed before transfer");
      }

      logger.info("Download", `Starting: ${download.title}`);

      // Mark as downloading (conditional on still queued so concurrent pause/delete wins cleanly)
      const claimed = await lease.mutate((tx) =>
        tx.download.updateMany({
          where: { id: downloadId, status: "queued" },
          data: { status: "downloading", nextRetryAt: null },
        })
      );
      if (claimed.count === 0 || isCancelled()) return;
      emitQueueUpdated("downloading");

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

      // Fail closed and reserve disk bytes process-wide before starting the transfer.
      const expectedDiskBytes = Number(download.totalSize > 0 ? download.totalSize : download.size);
      const diskDirectories = [downloadTempPath, downloadBasePath];
      await reserveDiskSpace(downloadId, diskDirectories, expectedDiskBytes);

      if (
        expectations?.programmeBinding &&
        transport.supportsProgrammeRevalidation &&
        "url" in source
      ) {
        const [{ revalidateMediathekProgramme }, { queryContent }] = await Promise.all([
          import("@/matching/pipeline"),
          import("@/orchestration/content-search"),
        ]);
        try {
          await revalidateMediathekProgramme(
            source.url,
            expectations,
            queryContent,
            undefined,
            jobSignal
          );
        } catch {
          throw new SourceDownloadError("Programme source no longer verified");
        }
      }

      let selectedContainer: Promise<"mkv" | "mp4"> | undefined;
      const getContainer = () =>
        (selectedContainer ??= isMkvConversionEnabled().then((enabled) =>
          enabled ? ("mkv" as const) : ("mp4" as const)
        ));

      let catalogueMeta: CatalogueDownloadMetadata | null = null;
      if (transport.supportsCatalogueMetadata) {
        try {
          const { getCatalogueStore } = await import("@/catalogue/store");
          catalogueMeta = await getCatalogueStore().findDownloadMetadataByVideoUrl(download.url);
        } catch {
          /* Catalogue lookup is optional; never delay or fail a download. */
        }
      }
      const broadcastDate = buildBroadcastDate(catalogueMeta);
      const binding = expectations?.programmeBinding;
      const singleTarget = binding && "target" in binding ? binding.target : undefined;
      const mkvMetadata: MkvContainerMetadata = {
        title: download.title,
        ...(catalogueMeta?.topic
          ? { show: catalogueMeta.topic }
          : binding?.topic
            ? { show: binding.topic }
            : {}),
        ...(singleTarget ? { season: singleTarget.season, episode: singleTarget.episode } : {}),
        ...(catalogueMeta?.title ? { episodeTitle: catalogueMeta.title } : {}),
        ...(broadcastDate ? { date: broadcastDate } : {}),
        ...(catalogueMeta?.channel ? { broadcaster: catalogueMeta.channel } : {}),
        ...(catalogueMeta?.description ? { description: catalogueMeta.description } : {}),
      };

      let lastProgressErrorLogAt = 0;
      const artifact = await transferSource(source, {
        stagingDirectory: tempJobDir,
        filename,
        getContainer,
        expectations,
        mkvMetadata,
        resumeAcrossRestarts: retryPolicy.resumeAcrossRestarts,
        reserveDiskSpace: (bytes, multiplier) =>
          reserveDiskSpace(
            downloadId,
            diskDirectories,
            bytes,
            multiplier !== undefined ? { multiplier } : undefined
          ),
        onPhaseChange: async (nextPhase) => {
          if (
            nextPhase !== "converting" ||
            lease.ownershipLost ||
            jobSignal.aborted ||
            isCancelled()
          ) {
            return;
          }
          await lease.mutate((tx) =>
            tx.download.updateMany({
              where: { id: downloadId, status: "downloading" },
              data: { status: "converting", speed: BigInt(0) },
            })
          );
          emitQueueUpdated("converting");
        },
        signal: jobSignal,
        onProgress: async (progress, downloadedBytes, totalBytes, speed) => {
          if (lease.ownershipLost || jobSignal.aborted || isCancelled()) return;
          const data = sanitizeProgressUpdate(progress, downloadedBytes, totalBytes, speed);
          try {
            await lease.writeProgress((tx) =>
              tx.download.updateMany({
                where: { id: downloadId, status: { in: ["downloading", "converting"] } },
                data,
              })
            );
            emitQueueUpdated("progress");
          } catch (error) {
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
      assertNotCancelled();
      lease.checkTransfer();

      const mergedMetadata: MkvContainerMetadata = artifact.metadataPatch
        ? { ...mkvMetadata, ...artifact.metadataPatch }
        : mkvMetadata;

      const completedSize = await postprocessAndCompleteDownload({
        downloadId,
        downloadUrl: download.url,
        filename,
        stagedPath: artifact.path,
        extension: artifact.extension,
        tempJobDir,
        completeJobDir,
        downloadBasePath,
        downloadTempPath,
        categoryDir,
        expectations,
        mkvMetadata: mergedMetadata,
        catalogueUrlSubtitle: catalogueMeta?.urlSubtitle ?? null,
        freshSubtitleTracks: artifact.subtitleTracks,
        getContainer,
        lease,
        jobSignal,
        isCancelled,
        assertNotCancelled,
      });
      if (completedSize === null) return;

      const downloadTime = Math.floor((Date.now() - startTime) / 1000);
      logger.info("Download", "Completed download", {
        jobId: downloadId,
        title: download.title,
        sizeMb: Math.round(completedSize / 1024 / 1024),
        durationSec: downloadTime,
      });
      recordActivity({
        category: "download",
        type: "download.completed",
        target: download.title,
        durationMs: Date.now() - startTime,
        outcome: "ok",
      });
      void notifyDownloadCompleted({
        title: download.title,
        category: download.category,
        sizeMb: Math.round(completedSize / 1024 / 1024),
        durationSec: downloadTime,
      });
    } catch (error) {
      if (error instanceof JobPausedError || isPaused()) {
        await lease
          .mutate((tx) =>
            tx.download.updateMany({
              where: { id: downloadId, status: { in: ["queued", "downloading", "converting"] } },
              data: { status: "paused", speed: BigInt(0), nextRetryAt: null },
            })
          )
          .catch(() => {});
        emitQueueUpdated("item.paused");
        logger.info("Download", "Paused active download", { jobId: downloadId });
        return;
      }
      if (error instanceof JobCancelledError || isCancelled()) {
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

      const retryable = isRetryableJobFailure(error);
      if (
        !runtime.shuttingDown &&
        !runtime.drainRequested &&
        !lease.ownershipLost &&
        retryable &&
        currentRetryCount < retryPolicy.autoRetryMaxAttempts
      ) {
        const nextAttempt = currentRetryCount + 1;
        const delayMs = computeRetryBackoffMs(nextAttempt);
        if (!retryPolicy.resumeAcrossRestarts) {
          await cleanupCancelledStagingDir(tempJobDir);
        }
        const scheduledAt = await scheduleJobAutoRetry({
          downloadId,
          nextAttempt,
          delayMs,
          errorMessage: failureMessage,
          lease,
        });
        if (scheduledAt) {
          logger.warn("Download", "Scheduled bounded auto-retry after transient transfer failure", {
            jobId: downloadId,
            attempt: nextAttempt,
            maxAttempts: retryPolicy.autoRetryMaxAttempts,
            delayMs,
          });
          return;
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
      if (!retryPolicy.resumeAcrossRestarts || (!runtime.shuttingDown && !retryable)) {
        await cleanupCancelledStagingDir(tempJobDir);
      }
      await markAsFailed(
        downloadId,
        runtime.shuttingDown
          ? "Worker interrupted; retry this job explicitly"
          : (runtime.pendingFailures.get(downloadId) ?? failureMessage),
        lease
      );
    } finally {
      releaseDiskSpaceReservation(downloadId);
      runtime.activeControllers.delete(downloadId);
      runtime.cancelledJobs.delete(downloadId);
      runtime.pausedJobs.delete(downloadId);
      for (const directory of [tempJobDir, completeJobDir]) {
        if (!directory) continue;
        await fs.rmdir(directory).catch((error: NodeJS.ErrnoException) => {
          if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) {
            logger.error("Download", "Could not remove empty job directory", describeError(error));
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
