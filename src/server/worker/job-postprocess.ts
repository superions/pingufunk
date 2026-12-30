import * as fs from "fs/promises";
import * as path from "path";
import type { JobSpec, MkvContainerMetadata } from "@/types/provider";
import type { SourceSubtitleTrack } from "@/types/source-media";
import { assertNewOutputPath } from "@/lib/download-paths";
import { inferMediaProxyScope } from "@/lib/http-transport";
import { emitQueueUpdated } from "@/lib/live-events";
import { describeError, logger } from "@/lib/logger";
import { productSettingsContext } from "@/lib/product-settings-context";
import { getSetting, isSubtitlesEnabled } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { correctAudioLanguage, resolveTargetAudioIso2 } from "../audio-language";
import { readBoundedProcess } from "../bounded-process";
import { reserveDiskSpace } from "../disk-space";
import { completeDownload, moveIntoJobDir } from "../download-completion";
import {
  stageCoverArtForDownload,
  stageFfmetadataChaptersFile,
  stageNfoSidecarFile,
} from "../media-nfo";
import { convertMp4ToMkvWithOptionalDualAudio } from "../secondary-audio";
import { buildSidecarSubtitleFilenames, stageSubtitlesForDownload } from "../subtitles";
import { getFfprobePath } from "../tool-paths";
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
  freshSubtitleTracks?: readonly SourceSubtitleTrack[];
  getContainer: () => Promise<"mkv" | "mp4">;
  lease: WorkerLease;
  jobSignal: AbortSignal;
  isCancelled: () => boolean;
  assertNotCancelled: () => void;
}

async function countExistingSubtitleStreams(mediaPath: string): Promise<number> {
  const probe = getFfprobePath();
  if (!path.isAbsolute(probe)) return 0;
  try {
    const result = await readBoundedProcess(
      probe,
      [
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-select_streams",
        "s",
        "-show_entries",
        "stream=index",
        "-of",
        "json",
        mediaPath,
      ],
      10_000
    );
    if (result.state !== "ok") return 0;
    const parsed = JSON.parse(result.output) as { streams?: unknown };
    return Array.isArray(parsed.streams) ? parsed.streams.length : 0;
  } catch {
    return 0;
  }
}

async function readPostprocessMetaOptions(): Promise<{
  embedCoverArt: boolean;
  writeNfo: boolean;
}> {
  try {
    return await productSettingsContext.exit(async () => {
      const [coverRaw, nfoRaw] = await Promise.all([
        getSetting("download.embedCoverArt"),
        getSetting("download.writeNfo"),
      ]);
      return {
        embedCoverArt: configuredSetting("download.embedCoverArt", coverRaw) === "true",
        writeNfo: configuredSetting("download.writeNfo", nfoRaw) === "true",
      };
    });
  } catch {
    return { embedCoverArt: false, writeNfo: false };
  }
}

/**
 * Post-process a transferred media artifact: stage fresh/stored/HLS subtitles, optional cover art
 * & chapters, single-pass MP4->MKV conversion with live FFmpeg progress, audio-language tagging,
 * optional NFO sidecar generation, and atomic completion move.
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
    catalogueUrlSubtitle,
    freshSubtitleTracks,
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
  const metaOptions = await readPostprocessMetaOptions();
  const stagedAuxFiles: string[] = [];

  try {
    const includeSubtitles = await isSubtitlesEnabled();
    const stagedSubtitles = includeSubtitles
      ? await stageSubtitlesForDownload(
          downloadUrl,
          tempJobDir,
          filename,
          jobSignal,
          catalogueUrlSubtitle,
          freshSubtitleTracks
        )
      : [];
    assertNotCancelled();

    const targetWillBeMkv =
      extension.toLowerCase() === ".mkv" ||
      (extension.toLowerCase() === ".mp4" && (await getContainer()) === "mkv");

    let enrichedMetadata: MkvContainerMetadata = { ...params.mkvMetadata };
    if (metaOptions.embedCoverArt && targetWillBeMkv && enrichedMetadata.thumbnailUrl) {
      const proxyScope = inferMediaProxyScope(downloadUrl);
      const cover = await stageCoverArtForDownload(
        enrichedMetadata.thumbnailUrl,
        tempJobDir,
        filename,
        jobSignal,
        proxyScope
      );
      if (cover) {
        stagedAuxFiles.push(cover.path);
        enrichedMetadata = {
          ...enrichedMetadata,
          coverArtPath: cover.path,
          coverArtMimeType: cover.mimeType,
        };
      }
    }

    if (enrichedMetadata.chapters?.length) {
      const chaptersPath = await stageFfmetadataChaptersFile(
        enrichedMetadata.chapters,
        tempJobDir,
        filename
      ).catch(() => null);
      if (chaptersPath) {
        stagedAuxFiles.push(chaptersPath);
        enrichedMetadata = { ...enrichedMetadata, chaptersFilePath: chaptersPath };
      }
    }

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
        mkvMetadata: enrichedMetadata,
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
      if (primaryAudioLanguage) {
        audioLanguageTaggedInPass = true;
      }
    } else if (
      extension.toLowerCase() === ".mkv" &&
      (stagedSubtitles.length > 0 ||
        Boolean(enrichedMetadata.coverArtPath || enrichedMetadata.chaptersFilePath))
    ) {
      const stagedStat = await fs.lstat(stagedPath);
      await reserveDiskSpace(downloadId, [downloadTempPath], stagedStat.size, { multiplier: 2 });
      const existingSubCount =
        stagedSubtitles.length > 0 ? await countExistingSubtitleStreams(stagedPath) : 0;
      const muxedPath = path.join(tempJobDir, `.${filename}.submux.mkv`);
      const { muxSubtitlesIntoMkv } = await import("@/transports/ffmpeg");
      const muxed = await muxSubtitlesIntoMkv(
        stagedPath,
        muxedPath,
        stagedSubtitles,
        jobSignal,
        enrichedMetadata,
        existingSubCount
      );
      if (muxed.success) {
        await fs.unlink(stagedPath).catch(() => {});
        await fs.rename(muxedPath, stagedPath);
      } else {
        await fs.unlink(muxedPath).catch(() => {});
        logger.warn(
          "Subtitles",
          "Optional MKV subtitle/attachment mux failed; keeping video unchanged",
          {
            jobId: downloadId,
          }
        );
      }
    }

    assertNotCancelled();
    if (!audioLanguageTaggedInPass) {
      await correctAudioLanguage(
        stagedPath,
        tempJobDir,
        downloadUrl,
        expectations,
        lease,
        jobSignal
      );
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

    if (metaOptions.writeNfo) {
      try {
        const nfoStagingPath = await stageNfoSidecarFile(tempJobDir, filename, enrichedMetadata);
        await moveIntoJobDir(
          nfoStagingPath,
          path.join(/*turbopackIgnore: true*/ completeJobDir, `${filename}.nfo`),
          tempJobDir,
          downloadBasePath,
          categoryDir,
          completeJobDir
        );
      } catch (error) {
        logger.warn("MediaMeta", "Optional NFO sidecar creation failed; keeping completed video", {
          jobId: downloadId,
          ...describeError(error),
        });
      }
    }

    if (convertedInput) await fs.unlink(convertedInput).catch(() => {});
    return await completeDownload(downloadId, finalPath, lease);
  } finally {
    await Promise.all(stagedAuxFiles.map((filePath) => fs.unlink(filePath).catch(() => {})));
  }
}
