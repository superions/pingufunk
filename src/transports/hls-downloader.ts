import * as fs from "fs/promises";
import * as path from "path";
import type { ProxyScope } from "@/lib/http-transport";
import { describeError, logger } from "@/lib/logger";
import type { MkvContainerMetadata } from "@/types/provider";
import type { SourceAudioKind } from "@/types/source-media";
import type { SecondaryAudioInput } from "./ffmpeg-args";
import {
  downloadVideo,
  parseYtdlpProgressLine,
  parseYtdlpSpeed,
  readFileSize,
  type YtdlpDownloadResult,
  type YtdlpProgressBytes,
} from "./ytdlp-runner";

export { downloadVideo, parseYtdlpProgressLine, type YtdlpDownloadResult, type YtdlpProgressBytes };

export interface HlsAdditionalAudioTrack {
  url: string;
  language: string;
  title?: string;
  kind?: SourceAudioKind;
}

export interface DownloadHlsStreamExtras {
  /** When true (e.g. muxed SRF HLS without separate audio playlist), run 1 transfer instead of 2. */
  muxedSingleStream?: boolean;
  /** Invoked before FFmpeg muxing starts so the worker marks the DB status `"converting"`. */
  onMuxStart?: () => Promise<void> | void;
  /** Re-evaluated before each stream half so live schedule/slot changes apply cleanly. */
  resolveLimitRateKbps?: () => Promise<number | undefined>;
  /** Optional extra audio tracks (>2 tracks, e.g. AD with `visual_impaired`, clear speech). */
  additionalAudioTracks?: readonly HlsAdditionalAudioTrack[];
}

/**
 * Download an HLS stream (single transfer for verified muxed streams, or separate video + audio
 * halves plus optional multi-track audio muxed locally with FFmpeg in one pass).
 * Forwards monotonic `downloadedBytes` and refined cumulative `totalBytes` (>= `downloadedBytes`)
 * so SABnzbd `mb`/`mbleft` counts down realistically; keeps `0`/`0` on `N/A`/`Unknown`.
 */
export async function downloadHlsStream(
  hlsUrl: string,
  outputPath: string,
  onProgress?: (
    percent: number,
    downloadedBytes: number,
    totalBytes: number,
    speed: number
  ) => Promise<void>,
  container: "mkv" | "mp4" = "mkv",
  maxHeight?: 480 | 720 | 1080,
  signal?: AbortSignal,
  selectedAudio?: { url: string; language?: string },
  secondaryAudio?: HlsAdditionalAudioTrack,
  mkvMetadata?: MkvContainerMetadata,
  limitRateKbps?: number,
  proxyScope?: ProxyScope,
  extras?: DownloadHlsStreamExtras
): Promise<YtdlpDownloadResult> {
  const tempDir = path.dirname(outputPath);
  const uid = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const videoTempPath = path.join(tempDir, `.hls-video-${uid}.mp4`);
  const audioTempPath = path.join(tempDir, `.hls-audio-${uid}.mp4`);
  let videoOutputPath = videoTempPath;
  let audioOutputPath = audioTempPath;
  const extraTempPaths: string[] = [];

  const allExtraSources: HlsAdditionalAudioTrack[] = [
    ...(secondaryAudio ? [secondaryAudio] : []),
    ...(extras?.additionalAudioTracks ?? []),
  ];

  let lastOverallPercent = 0;
  let lastDownloadedBytes = 0;
  let lastTotalBytes = 0;
  let videoCompletedBytes = 0;
  const resolveRate = () =>
    extras?.resolveLimitRateKbps ? extras.resolveLimitRateKbps() : Promise.resolve(limitRateKbps);

  const forwardProgress =
    (base: number, span: number, phase: "video" | "audio") =>
    async (percent: number, speedStr: string, _eta: string, bytes?: YtdlpProgressBytes) => {
      if (!onProgress) return;
      const overall = base + (percent / 100) * span;
      if (overall <= lastOverallPercent) return;
      lastOverallPercent = overall;
      const reportedTotal = bytes?.totalBytes ?? 0;
      const reportedDownloaded = bytes?.downloadedBytes ?? 0;
      if (reportedTotal > 0) {
        const offset = phase === "audio" ? videoCompletedBytes : 0;
        lastDownloadedBytes = Math.max(lastDownloadedBytes, offset + reportedDownloaded);
        lastTotalBytes = Math.max(lastDownloadedBytes, offset + reportedTotal);
      } else if (phase === "audio" && lastTotalBytes > 0) {
        lastDownloadedBytes = Math.max(lastDownloadedBytes, videoCompletedBytes);
        lastTotalBytes = Math.max(lastTotalBytes, lastDownloadedBytes);
      }
      await onProgress(overall, lastDownloadedBytes, lastTotalBytes, parseYtdlpSpeed(speedStr));
    };

  try {
    // Verified muxed single-stream HLS (e.g. SRF without separate audio media URIs):
    // download once directly instead of fetching the whole stream twice.
    if (extras?.muxedSingleStream && !selectedAudio && allExtraSources.length === 0) {
      const activeLimit = await resolveRate();
      const singleResult = await downloadVideo(hlsUrl, {
        outputPath,
        container,
        format: maxHeight
          ? `best[height<=${maxHeight}]/bestvideo[height<=${maxHeight}]+bestaudio/best`
          : "best/bestvideo+bestaudio",
        ...(proxyScope ? { proxyScope } : {}),
        ...(activeLimit ? { limitRateKbps: activeLimit } : {}),
        onProgress: forwardProgress(0, 99, "video"),
        signal,
      });
      if (!singleResult.success) return singleResult;
      if (onProgress) {
        const finalFileBytes =
          lastTotalBytes > 0 ? await readFileSize(singleResult.outputPath ?? outputPath) : 0;
        const finalBytes =
          lastTotalBytes > 0 ? Math.max(finalFileBytes, lastTotalBytes, lastDownloadedBytes) : 0;
        await onProgress(100, finalBytes, finalBytes, 0).catch((error) => {
          logger.error("HLS", "Failed to report final progress", describeError(error));
        });
      }
      return { success: true, outputPath: singleResult.outputPath ?? outputPath };
    }

    const videoLimit = await resolveRate();
    const videoResult = await downloadVideo(hlsUrl, {
      outputPath: videoTempPath,
      container: "mp4",
      format: maxHeight
        ? `bestvideo[height<=${maxHeight}]/best[height<=${maxHeight}]`
        : "bestvideo/best",
      ...(proxyScope ? { proxyScope } : {}),
      ...(videoLimit ? { limitRateKbps: videoLimit } : {}),
      onProgress: forwardProgress(0, 85, "video"),
      signal,
    });
    videoOutputPath = videoResult.outputPath ?? videoTempPath;
    if (!videoResult.success) return videoResult;
    if (onProgress) {
      const actualVideoBytes = await readFileSize(videoOutputPath);
      videoCompletedBytes =
        actualVideoBytes > 0
          ? Math.max(actualVideoBytes, lastDownloadedBytes)
          : Math.max(lastTotalBytes, lastDownloadedBytes);
    }

    if (extras?.muxedSingleStream && !selectedAudio) {
      // Primary stream already carries muxed audio; reuse it as the primary audio input for multi-track muxing.
      audioOutputPath = videoOutputPath;
    } else {
      const audioLimit = await resolveRate();
      const audioResult = await downloadVideo(selectedAudio?.url ?? hlsUrl, {
        outputPath: audioTempPath,
        container: "mp4",
        format: maxHeight ? `bestaudio/best[height<=${maxHeight}]` : "bestaudio/best",
        ...(proxyScope ? { proxyScope } : {}),
        ...(audioLimit ? { limitRateKbps: audioLimit } : {}),
        onProgress: forwardProgress(85, 10, "audio"),
        signal,
      });
      audioOutputPath = audioResult.outputPath ?? audioTempPath;
      if (!audioResult.success) return audioResult;
    }

    // Optional original / AD / clear-speech additional tracks for multi-track MKV; failures fail open per track.
    const stagedExtraInputs: SecondaryAudioInput[] = [];
    for (let i = 0; i < allExtraSources.length; i++) {
      if (signal?.aborted) break;
      const track = allExtraSources[i];
      const trackTempPath = path.join(tempDir, `.hls-audio${i + 2}-${uid}.mp4`);
      const extraLimit = await resolveRate();
      const extraResult = await downloadVideo(track.url, {
        outputPath: trackTempPath,
        container: "mp4",
        format: "bestaudio/best",
        ...(proxyScope ? { proxyScope } : {}),
        ...(extraLimit ? { limitRateKbps: extraLimit } : {}),
        signal,
      });
      if (extraResult.success) {
        const resolvedPath = extraResult.outputPath ?? trackTempPath;
        extraTempPaths.push(resolvedPath);
        stagedExtraInputs.push({
          path: resolvedPath,
          language: track.language,
          ...(track.title ? { title: track.title } : {}),
          ...(track.kind ? { kind: track.kind } : {}),
        });
      } else {
        extraTempPaths.push(trackTempPath);
        logger.warn(
          "HLS",
          "Optional additional audio download failed; continuing without extra track",
          { language: track.language, kind: track.kind }
        );
      }
    }

    await extras?.onMuxStart?.();

    const { mergeVideoAudio } = await import("./ffmpeg");
    const runMerge = (additionalTracks: SecondaryAudioInput[] | undefined) => {
      const base = [videoOutputPath, audioOutputPath, outputPath, signal] as const;
      const audioArg =
        additionalTracks && additionalTracks.length === 1
          ? additionalTracks[0]
          : additionalTracks && additionalTracks.length > 1
            ? additionalTracks
            : undefined;
      if (mkvMetadata) {
        return mergeVideoAudio(...base, true, selectedAudio?.language, audioArg, mkvMetadata);
      }
      if (audioArg) {
        return mergeVideoAudio(...base, true, selectedAudio?.language, audioArg);
      }
      if (selectedAudio?.language) {
        return mergeVideoAudio(...base, true, selectedAudio.language);
      }
      return mergeVideoAudio(...base);
    };

    let mergeResult = await runMerge(stagedExtraInputs.length > 0 ? stagedExtraInputs : undefined);
    if (!mergeResult.success && stagedExtraInputs.length > 0 && !signal?.aborted) {
      logger.warn(
        "HLS",
        "Optional multi-track HLS mux failed; retrying single-track primary audio mux",
        { extraTrackCount: stagedExtraInputs.length }
      );
      await fs.unlink(outputPath).catch(() => {});
      mergeResult = await runMerge(undefined);
    }
    if (!mergeResult.success) {
      await fs.unlink(outputPath).catch(() => {});
      return { success: false, error: mergeResult.error };
    }

    if (onProgress) {
      const finalFileBytes =
        lastTotalBytes > 0 ? await readFileSize(mergeResult.outputPath ?? outputPath) : 0;
      const finalBytes =
        lastTotalBytes > 0 ? Math.max(finalFileBytes, lastTotalBytes, lastDownloadedBytes) : 0;
      await onProgress(100, finalBytes, finalBytes, 0).catch((error) => {
        logger.error("HLS", "Failed to report final progress", describeError(error));
      });
    }

    return { success: true, outputPath: mergeResult.outputPath };
  } catch (error) {
    logger.error("HLS", "Stream download failed", describeError(error));
    return { success: false, error: "Stream download failed" };
  } finally {
    const prefixes = [
      `.hls-video-${uid}.`,
      `.hls-audio-${uid}.`,
      ...allExtraSources.map((_, idx) => `.hls-audio${idx + 2}-${uid}.`),
    ];
    const entries = await fs.readdir(tempDir).catch(() => [] as string[]);
    const cleanupPaths = new Set([
      videoOutputPath,
      ...(audioOutputPath !== videoOutputPath ? [audioOutputPath] : []),
      ...extraTempPaths,
      ...entries
        .filter((name) => prefixes.some((prefix) => name.startsWith(prefix)))
        .map((name) => path.join(tempDir, name)),
    ]);
    await Promise.all([...cleanupPaths].map((file) => fs.unlink(file).catch(() => {})));
  }
}
