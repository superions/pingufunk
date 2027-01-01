import * as fs from "fs/promises";
import { createHash } from "node:crypto";
import * as path from "path";
import { prisma } from "@/lib/db";
import { isMkvConversionEnabled, isSubtitlesEnabled } from "@/lib/settings";
import { readPersistedJobSpec } from "@/lib/job-spec";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import {
  assertNewOutputPath,
  categoryDirectory,
  ensureOwnedDirectory,
  getDownloadBasePath,
  jobDirectoryName,
  publicDownloadCategory,
  safeReleaseName,
} from "@/lib/download-paths";
import { describeError, logger } from "@/lib/logger";
import { emitQueueUpdated } from "@/lib/live-events";
import { notifyDownloadCompleted } from "@/lib/notifications";
import { recordActivity } from "@/lib/activity-log";
import { downloadSource, getTransportDescriptor, transferSource } from "@/transports/dispatch";
import type { CatalogueDownloadMetadata } from "@/catalogue/types";
import type { JobTransport, MkvContainerMetadata } from "@/types/provider";
import type { WorkerLease } from "../worker-lease";
import { releaseDiskSpace, reserveDiskSpace } from "../disk-space";
import { buildSidecarSubtitleFilenames, stageSubtitlesForDownload } from "../subtitles";
import { convertMp4ToMkvWithOptionalDualAudio } from "../secondary-audio";
import { SourceDownloadError } from "@/lib/download-failure";
import { completeDownload, moveIntoJobDir } from "../download-completion";
import { correctAudioLanguage } from "../audio-language";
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

    const isPaused = () =>
      runtime.pausedJobs.has(downloadId) && !runtime.cancelledJobs.has(downloadId);
    const isCancelled = () =>
      runtime.cancelledJobs.has(downloadId) ||
      (jobController.signal.aborted && !runtime.pausedJobs.has(downloadId));
    const assertNotCancelled = () => {
      if (isPaused()) throw new JobPausedError();
      if (isCancelled()) throw new JobCancelledError();
    };

    try {
      // Get download info
      const download = await prisma.download.findUnique({
        where: { id: downloadId },
      });

      if (!download || download.status !== "queued" || isCancelled() || isPaused()) {
        return;
      }
      const expectations = readPersistedJobSpec(download.mediaExpectations, download.url);
      const source = downloadSource(download.url, expectations);
      const transport = getTransportDescriptor(source.family);
      if (family && source.family !== family)
        throw new SourceDownloadError("Queued source changed before transfer");

      logger.info("Download", `Starting: ${download.title}`);

      // Mark as downloading (conditional on still queued so concurrent pause/delete wins cleanly)
      const claimed = await lease.mutate((tx) =>
        tx.download.updateMany({
          where: { id: downloadId, status: "queued" },
          data: { status: "downloading" },
        })
      );
      if (claimed.count === 0) return;
      assertNotCancelled();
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

      // Fail closed before starting the HTTP/HLS transfer if free disk space is insufficient,
      // reserving expected bytes across concurrent worker lanes until this job settles.
      const expectedDiskBytes = Number(download.totalSize > 0 ? download.totalSize : download.size);
      await reserveDiskSpace(downloadId, [downloadTempPath, downloadBasePath], expectedDiskBytes);

      // Revalidate frozen programme binding before transfer when supported by the transport.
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

      // Single optional local catalogue lookup supplies subtitle URL, broadcaster, and broadcast date
      // without extra queries or external API calls.
      let catalogueMeta: CatalogueDownloadMetadata | null = null;
      if (transport.supportsCatalogueMetadata) {
        try {
          const { getCatalogueStore } = await import("@/catalogue/store");
          catalogueMeta = await getCatalogueStore().findDownloadMetadataByVideoUrl(download.url);
        } catch {
          /* Catalogue lookup is optional; never delay or fail a download. */
        }
      }
      const broadcastDate = (() => {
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
      })();
      const mkvMetadata: MkvContainerMetadata = {
        title: download.title,
        ...(broadcastDate ? { date: broadcastDate } : {}),
        ...(catalogueMeta?.channel ? { broadcaster: catalogueMeta.channel } : {}),
      };

      // The validated durable payload selects its source; the worker stays source-agnostic.
      let lastProgressErrorLogAt = 0;
      const artifact = await transferSource(source, {
        stagingDirectory: tempJobDir,
        filename,
        getContainer,
        expectations,
        mkvMetadata,
        signal: jobSignal,
        reserveDiskSpace: (bytes) =>
          reserveDiskSpace(downloadId, [downloadTempPath, downloadBasePath], bytes),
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
      assertNotCancelled();
      lease.checkTransfer();
      let stagedPath = artifact.path;
      let extension = artifact.extension;
      let convertedInput: string | undefined;

      // Resolve and stage optional subtitles token-free: fresh transport tracks first (e.g. YouTube),
      // then stored SourceEnrichment / CatalogueStore fallback.
      const includeSubtitles = await isSubtitlesEnabled();
      const stagedSubtitles = includeSubtitles
        ? await stageSubtitlesForDownload(
            download.url,
            tempJobDir,
            filename,
            jobSignal,
            catalogueMeta?.urlSubtitle ?? null,
            artifact.subtitleTracks
          )
        : [];
      assertNotCancelled();

      if (extension.toLowerCase() === ".mp4" && (await getContainer()) === "mkv") {
        const convertedPath = path.join(tempJobDir, `${filename}.mkv`);
        await assertNewOutputPath(convertedPath);
        assertNotCancelled();
        lease.checkTransfer();
        const markedConverting = await lease.mutate((tx) =>
          tx.download.updateMany({
            where: { id: downloadId, status: "downloading" },
            data: { status: "converting" },
          })
        );
        if (markedConverting.count === 0) {
          await cleanupCancelledStagingDir(tempJobDir);
          return;
        }
        assertNotCancelled();
        emitQueueUpdated("converting");
        const conversion = await convertMp4ToMkvWithOptionalDualAudio({
          downloadId,
          downloadUrl: download.url,
          stagingDir: tempJobDir,
          filename,
          stagedPath,
          convertedPath,
          subtitles: stagedSubtitles,
          mkvMetadata,
          primaryAudioLanguage: expectations?.audioLanguage ?? null,
          signal: jobSignal,
          isCancelled: () => isCancelled() || isPaused(),
        });
        assertNotCancelled();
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
        const { muxSubtitlesIntoMkv } = await import("@/transports/ffmpeg");
        const muxed = await muxSubtitlesIntoMkv(
          stagedPath,
          muxedPath,
          stagedSubtitles,
          jobSignal,
          mkvMetadata
        );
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

      assertNotCancelled();
      await correctAudioLanguage(
        stagedPath,
        tempJobDir,
        download.url,
        expectations,
        lease,
        jobSignal
      );
      assertNotCancelled();

      // Every backend converges on the same owned move and completion path.
      const finalPath = path.join(/*turbopackIgnore: true*/ completeJobDir, filename + extension);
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
            path.join(/*turbopackIgnore: true*/ completeJobDir, sidecarName),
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
      void notifyDownloadCompleted({
        title: download.title,
        category: download.category,
        sizeBytes: size,
        durationSec: downloadTime,
      });
    } catch (error) {
      // Explicit user pause must clean staging files and return the job to `paused` (never `failed` or stuck `converting`).
      if (error instanceof JobPausedError || isPaused()) {
        await cleanupCancelledStagingDir(tempJobDir);
        if (!lease.ownershipLost) {
          await lease
            .mutate((tx) =>
              tx.download.updateMany({
                where: { id: downloadId, status: { in: ["queued", "downloading", "converting"] } },
                data: {
                  status: "paused",
                  speed: BigInt(0),
                  progress: 0,
                  downloadedBytes: BigInt(0),
                },
              })
            )
            .catch(() => {});
        }
        emitQueueUpdated("item.paused");
        logger.info("Download", "Paused active download", { jobId: downloadId });
        return;
      }
      // Explicit user cancellation must clean staging files and never write a late "failed" row.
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
      releaseDiskSpace(downloadId);
      runtime.activeControllers.delete(downloadId);
      runtime.cancelledJobs.delete(downloadId);
      runtime.pausedJobs.delete(downloadId);
      // Remove only empty directories owned by this job. A failed tool's
      // unexpected leftovers remain visible for diagnosis, never swept broadly.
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
