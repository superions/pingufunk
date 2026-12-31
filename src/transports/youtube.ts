import path from "node:path";
import * as fs from "node:fs/promises";
import { resolveYoutubeMedia } from "@/sources/registry";
import { youtubeSourceReferenceSchema } from "@/lib/youtube-source";
import { assertNewOutputPath } from "@/lib/download-paths";
import { SourceDownloadError, transferFailureMessage } from "@/lib/download-failure";
import { describeError, logger } from "@/lib/logger";
import { isOriginalAudioEnabled } from "@/lib/settings";
import { downloadFile } from "./download-transfer";
import { paceDownloadBytes, registerActiveTransferSlot } from "@/lib/bandwidth-pacer";
import type { SourceDownloadAdapter } from "@/types/provider";

async function assertSafeResumableStagingFile(
  filePath: string,
  allowExisting: boolean
): Promise<void> {
  if (!allowExisting) {
    await assertNewOutputPath(filePath);
    return;
  }
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new SourceDownloadError("Invalid staged media file");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

/**
 * Compute byte-weighted overall percentage (0..99) across YouTube video + audio halves
 * instead of a fixed 50/50 split that makes large video + small audio jump abruptly.
 */
export function computeYoutubeByteWeightedProgress(params: {
  halfIndex: 0 | 1;
  halfPercent: number;
  halfDownloadedBytes: number;
  halfTotalBytes: number;
  completedBytesBeforeHalf: number;
  resolvedTotalSize: number;
}): { percent: number; downloadedBytes: number; totalBytes: number } {
  const downloadedBytes = params.completedBytesBeforeHalf + params.halfDownloadedBytes;
  if (params.halfIndex === 0) {
    // When full video+audio total is known (or inferred from video + ~10% audio), weight directly by bytes.
    const estimatedTotal = Math.max(
      downloadedBytes,
      params.resolvedTotalSize,
      params.halfTotalBytes > 0 ? Math.round(params.halfTotalBytes * 1.1) : 0
    );
    const percent =
      estimatedTotal > 0
        ? Math.min(98, Math.floor((downloadedBytes / estimatedTotal) * 100))
        : Math.min(90, Math.floor(params.halfPercent * 0.9));
    return { percent, downloadedBytes, totalBytes: estimatedTotal };
  }

  const combinedTotal = Math.max(
    downloadedBytes,
    params.completedBytesBeforeHalf + params.halfTotalBytes,
    params.resolvedTotalSize
  );
  const percent =
    combinedTotal > 0
      ? Math.min(99, Math.floor((downloadedBytes / combinedTotal) * 100))
      : Math.min(99, 90 + Math.floor(params.halfPercent * 0.09));
  return { percent, downloadedBytes, totalBytes: combinedTotal };
}

/** YouTube dual-stream transport and local FFmpeg mux with fresh-URL cross-restart resume. */
export const youtubeDownloadAdapter: SourceDownloadAdapter = {
  async transfer(value, context) {
    const source = youtubeSourceReferenceSchema.parse(value);
    context.signal.throwIfAborted();
    const { getFfmpegPath, mergeVideoAudio, trimMediaSegmentsLosslessly } =
      await import("./ffmpeg");
    await fs.access(getFfmpegPath());
    const slot = registerActiveTransferSlot("youtube");
    try {
      // Always resolve fresh signed googlevideo URLs before starting or resuming a transfer.
      const resolved = await resolveYoutubeMedia(source, context.signal, source.selection, {
        includeSponsorBlock: true,
      });
      if (resolved.size > 0 && context.reserveDiskSpace) {
        await context.reserveDiskSpace(resolved.size);
      }
      const wantSecondaryAudio =
        Boolean(resolved.secondaryAudio) && (await isOriginalAudioEnabled().catch(() => false));
      // VP9/AV1/Opus streams cannot be stream-copied conformantly into MP4; force lossless MKV.
      const requiresMkv =
        resolved.selection.vcodec === "vp9" ||
        resolved.selection.vcodec === "av1" ||
        resolved.selection.acodec === "opus" ||
        (wantSecondaryAudio && resolved.secondaryAudio?.acodec === "opus");
      const extension = "." + (requiresMkv ? "mkv" : await context.getContainer());
      const video = path.join(context.stagingDirectory, context.filename + ".video");
      const audio = path.join(context.stagingDirectory, context.filename + ".audio");
      const secondaryAudioFile = path.join(
        context.stagingDirectory,
        context.filename + ".audio-ov"
      );
      const output = path.join(context.stagingDirectory, context.filename + extension);
      const resumeEnabled = Boolean(context.resumeAcrossRestarts);
      await assertSafeResumableStagingFile(video, resumeEnabled);
      await assertSafeResumableStagingFile(audio, resumeEnabled);
      if (resumeEnabled) {
        await fs.unlink(output).catch(() => {});
        await fs.unlink(secondaryAudioFile).catch(() => {});
      }
      await assertNewOutputPath(output);

      let completedBytes = 0;
      for (const [index, url, file] of [
        [0, resolved.videoUrl, video],
        [1, resolved.audioUrl, audio],
      ] as const) {
        const failure = await downloadFile(
          url,
          file,
          async (progress, bytes, total, speed) => {
            const weighted = computeYoutubeByteWeightedProgress({
              halfIndex: index,
              halfPercent: progress,
              halfDownloadedBytes: bytes,
              halfTotalBytes: total,
              completedBytesBeforeHalf: completedBytes,
              resolvedTotalSize: resolved.size,
            });
            await context.onProgress(
              weighted.percent,
              weighted.downloadedBytes,
              weighted.totalBytes,
              speed
            );
          },
          context.signal,
          {
            chunkSize: 10 * 1024 * 1024,
            pace: paceDownloadBytes,
            proxyScope: "youtube",
            reserveDiskSpace: context.reserveDiskSpace,
            resumeExisting: resumeEnabled,
            preservePartialOnRetryableFailure: resumeEnabled,
            markCompletedSidecar: resumeEnabled && index === 0,
          }
        );
        if (failure) throw new SourceDownloadError(transferFailureMessage(failure), failure);
        completedBytes += (await fs.stat(/*turbopackIgnore: true*/ file)).size;
      }

      // Optional original-language secondary audio track (best-effort; never fails primary download).
      let stagedSecondaryAudio: { path: string; language: string } | undefined;
      if (wantSecondaryAudio && extension === ".mkv" && resolved.secondaryAudio) {
        try {
          await assertNewOutputPath(secondaryAudioFile);
          const ovFailure = await downloadFile(
            resolved.secondaryAudio.url,
            secondaryAudioFile,
            undefined,
            context.signal,
            {
              chunkSize: 10 * 1024 * 1024,
              pace: paceDownloadBytes,
              proxyScope: "youtube",
              reserveDiskSpace: context.reserveDiskSpace,
            }
          );
          if (!ovFailure) {
            completedBytes += (await fs.stat(/*turbopackIgnore: true*/ secondaryAudioFile)).size;
            stagedSecondaryAudio = {
              path: secondaryAudioFile,
              language: resolved.secondaryAudio.language,
            };
          } else {
            await fs.unlink(secondaryAudioFile).catch(() => {});
            logger.warn(
              "YouTube",
              "Optional OV secondary audio download failed; keeping German primary audio"
            );
          }
        } catch (error) {
          if (context.signal.aborted) throw error;
          await fs.unlink(secondaryAudioFile).catch(() => {});
          logger.warn(
            "YouTube",
            "Optional OV secondary audio download failed; keeping German primary audio",
            describeError(error)
          );
        }
      }

      if (completedBytes > 0 && context.reserveDiskSpace) {
        // Reserve 2x staging headroom before lossless FFmpeg muxing writes the combined container.
        await context.reserveDiskSpace(completedBytes, 2);
      }
      await context.onPhaseChange?.("converting");

      const containerMeta = resolved.containerMeta;
      const mkvMetadata = {
        title: context.filename,
        broadcaster: "YouTube",
        ...context.mkvMetadata,
        ...containerMeta,
      };
      let mux = await mergeVideoAudio(
        video,
        audio,
        output,
        context.signal,
        false,
        resolved.selection.language,
        stagedSecondaryAudio,
        mkvMetadata
      );
      if (!mux.success && stagedSecondaryAudio) {
        // Fall back to primary-only lossless mux if optional secondary audio fails to mux.
        await fs.unlink(output).catch(() => {});
        logger.warn("YouTube", "Dual-audio mux failed; retrying with primary audio track only");
        mux = await mergeVideoAudio(
          video,
          audio,
          output,
          context.signal,
          false,
          resolved.selection.language,
          undefined,
          mkvMetadata
        );
      }
      if (!mux.success) {
        await fs.unlink(output).catch(() => {});
        throw new SourceDownloadError("YouTube media mux failed");
      }

      // Opt-in SponsorBlock `remove` mode: lossless segment trim with automatic fallback to intact output.
      if (
        resolved.sponsorBlockMode === "remove" &&
        resolved.sponsorKeepRanges &&
        resolved.sponsorKeepRanges.length > 0
      ) {
        const trimmedOutput = path.join(
          context.stagingDirectory,
          `.${context.filename}.sb-trimmed${extension}`
        );
        const trimmed = await trimMediaSegmentsLosslessly(
          output,
          trimmedOutput,
          resolved.sponsorKeepRanges,
          context.stagingDirectory,
          context.signal
        );
        if (trimmed.success) {
          await fs.rename(trimmedOutput, output);
        } else {
          await fs.unlink(trimmedOutput).catch(() => {});
          logger.warn(
            "YouTube",
            "Optional SponsorBlock trim failed; keeping intact lossless download"
          );
        }
      }

      await Promise.all([
        fs.unlink(video).catch(() => {}),
        fs.unlink(audio).catch(() => {}),
        fs.unlink(secondaryAudioFile).catch(() => {}),
        fs.unlink(`${video}.resume.json`).catch(() => {}),
        fs.unlink(`${audio}.resume.json`).catch(() => {}),
      ]);
      return {
        path: output,
        extension,
        ...(resolved.subtitleTracks.length > 0 ? { subtitleTracks: resolved.subtitleTracks } : {}),
        ...(containerMeta ? { metadataPatch: containerMeta } : {}),
      };
    } finally {
      slot.release();
    }
  },
};
