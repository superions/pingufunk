import * as fs from "fs/promises";
import * as path from "path";
import type { JobSpec, MkvContainerMetadata } from "@/types/provider";
import { assertNewOutputPath } from "@/lib/download-paths";
import { emitQueueUpdated } from "@/lib/live-events";
import { describeError, logger } from "@/lib/logger";
import { isSubtitlesEnabled } from "@/lib/settings";
import { correctAudioLanguage, resolveTargetAudioIso2 } from "../audio-language";
import { reserveDiskSpace } from "../disk-space";
import { completeDownload, moveIntoJobDir } from "../download-completion";
import { convertMp4ToMkvWithOptionalDualAudio } from "../secondary-audio";
import { buildSidecarSubtitleFilenames, stageSubtitlesForDownload } from "../subtitles";
import type { WorkerLease } from "../worker-lease";
import { cleanupCancelledStagingDir, markAsFailed, sanitizeProgressUpdate } from "./recovery";

export interface PostprocessDownloadParams {
  downloadId: string;
  downloadUrl: string;
  filename: string;
  stagedPath: string;
  extension: string;
  tempJobDir: string;
  completeJobDir: string;
  downloadBasePath: string;
  downloadTempPath: string;
  categoryDir: string;
  expectations: JobSpec | null;
  mkvMetadata: MkvContainerMetadata;
  catalogueUrlSubtitle: string | null;
  getContainer: () => Promise<"mkv" | "mp4">;
  lease: WorkerLease;
  jobSignal: AbortSignal;
  isCancelled: () => boolean;
  assertNotCancelled: () => void;
}

/**
 * Post-process a transferred media artifact: stage optional subtitles, convert MP4->MKV
 * with live FFmpeg progress reporting, tag audio language, and atomically move into output.
 * Returns completed file size in bytes, or `null` when the job was cancelled or marked failed.
 */
export async function postprocessAndCompleteDownload(
  params: PostprocessDownloadParams
): Promise<number | null> {
  const {
    downloadId,
    downloadUrl,
    filename,
    tempJobDir,
    completeJobDir,
    downloadBasePath,
    downloadTempPath,
    categoryDir,
    expectations,
    mkvMetadata,
    catalogueUrlSubtitle,
    getContainer,
    lease,
    jobSignal,
    isCancelled,
    assertNotCancelled,
  } = params;

  let stagedPath = params.stagedPath;
  let extension = params.extension;
  let convertedInput: string | undefined;
  let audioLanguageTaggedInPass = false;
  const primaryAudioLanguage = resolveTargetAudioIso2(expectations?.audioLanguage) ?? undefined;

  const includeSubtitles = await isSubtitlesEnabled();
  const stagedSubtitles = includeSubtitles
    ? await stageSubtitlesForDownload(
        downloadUrl,
        tempJobDir,
        filename,
        jobSignal,
        catalogueUrlSubtitle
      )
    : [];
  assertNotCancelled();

  if (extension.toLowerCase() === ".mp4" && (await getContainer()) === "mkv") {
    const stagedStat = await fs.lstat(stagedPath);
    await reserveDiskSpace(downloadId, [downloadTempPath], stagedStat.size, { multiplier: 2 });
    const convertedPath = path.join(tempJobDir, `${filename}.mkv`);
    await assertNewOutputPath(convertedPath);
    assertNotCancelled();
    lease.checkTransfer();
    const markedConverting = await lease.mutate((tx) =>
      tx.download.updateMany({
        where: { id: downloadId, status: "downloading" },
        data: { status: "converting", progress: 0, speed: BigInt(0) },
      })
    );
    if (markedConverting.count === 0) {
      await cleanupCancelledStagingDir(tempJobDir);
      return null;
    }
    assertNotCancelled();
    emitQueueUpdated("converting");

    // Throttle live FFmpeg remux progress updates into `lease.writeProgress` without blocking ffmpeg.
    let lastFfmpegPercent = -1;
    let lastFfmpegWriteAt = 0;
    let ffmpegProgressInFlight = false;
    const onFfmpegProgress = (percent: number) => {
      if (lease.ownershipLost || jobSignal.aborted || isCancelled() || ffmpegProgressInFlight) {
        return;
      }
      const clamped = Math.min(99, Math.max(0, Math.round(percent)));
      const now = Date.now();
      if (clamped <= lastFfmpegPercent && now - lastFfmpegWriteAt < 1000) return;
      lastFfmpegPercent = clamped;
      lastFfmpegWriteAt = now;
      ffmpegProgressInFlight = true;
      const data = sanitizeProgressUpdate(clamped, stagedStat.size, stagedStat.size, 0);
      void lease
        .writeProgress((tx) =>
          tx.download.updateMany({
            where: { id: downloadId, status: "converting" },
            data: { progress: data.progress, speed: BigInt(0) },
          })
        )
        .then(() => emitQueueUpdated("progress"))
        .catch(() => {
          /* Best-effort FFmpeg progress persistence; never interrupt remux. */
        })
        .finally(() => {
          ffmpegProgressInFlight = false;
        });
    };

    const conversion = await convertMp4ToMkvWithOptionalDualAudio({
      downloadId,
      downloadUrl,
      stagingDir: tempJobDir,
      filename,
      stagedPath,
      stagedPrimaryBytes: stagedStat.size,
      convertedPath,
      subtitles: stagedSubtitles,
      mkvMetadata,
      primaryAudioLanguage,
      onProgress: onFfmpegProgress,
      signal: jobSignal,
      isCancelled,
    });
    assertNotCancelled();
    if (!conversion.success) {
      await fs.unlink(stagedPath).catch(() => {});
      await markAsFailed(downloadId, conversion.error || "Conversion failed", lease);
      return null;
    }
    convertedInput = stagedPath;
    stagedPath = convertedPath;
    extension = ".mkv";
    // Primary audio tag was already written in the single-pass MP4->MKV FFmpeg invocation.
    if (primaryAudioLanguage) {
      audioLanguageTaggedInPass = true;
    }
  } else if (extension.toLowerCase() === ".mkv" && stagedSubtitles.length > 0) {
    const stagedStat = await fs.lstat(stagedPath);
    await reserveDiskSpace(downloadId, [downloadTempPath], stagedStat.size, { multiplier: 2 });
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
  if (!audioLanguageTaggedInPass) {
    await correctAudioLanguage(stagedPath, tempJobDir, downloadUrl, expectations, lease, jobSignal);
  }
  assertNotCancelled();

  const finalPath = path.join(/*turbopackIgnore: true*/ completeJobDir, filename + extension);
  lease.checkTransfer();
  await moveIntoJobDir(
    stagedPath,
    finalPath,
    tempJobDir,
    downloadBasePath,
    categoryDir,
    completeJobDir,
    downloadId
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
  return completeDownload(downloadId, finalPath, lease);
}
