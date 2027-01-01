import { spawn } from "child_process";
import { constants as fsConstants } from "node:fs";
import * as fs from "fs/promises";
import * as path from "path";
import { bindOwnedProcessAbort, buildSafeChildEnv } from "@/lib/owned-process";
import {
  buildBaseYtdlpArgs,
  ensureYtdlpExists,
  getConfiguredYtdlpPath,
  getYtdlpProxyUrl,
} from "@/lib/ytdlp-binary";
import { buildYtdlpProxySpawn } from "@/lib/proxy-routing";
import { describeError, logger } from "@/lib/logger";
import { MIN_HLS_LIMIT_RATE_KBPS } from "@/lib/bandwidth-policy";
import type { MkvContainerMetadata } from "@/types/provider";

const DOWNLOAD_STALL_TIMEOUT_MS = 10 * 60_000;
// Hard wall-clock cap per stream half (in addition to the 10-minute stall timer) so trickle-stalls terminate.
const DOWNLOAD_MAX_WALL_CLOCK_MS = 4 * 60 * 60_000;
const PROGRESS_MIN_DELTA_PERCENT = 1;
const PROGRESS_MIN_INTERVAL_MS = 1_000;
const MAX_STDOUT_LINE_BUFFER = 65_536;
const YTDLP_PROGRESS_PERCENT =
  /\[download\]\s+(\d+(?:\.\d+)?)%\s+of\s+(?:~\s*)?(?:(\d+(?:\.\d+)?)\s*([A-Za-z]\S*)|N\/A|Unknown)(?=\s|$)/i;
const YTDLP_PROGRESS_SPEED = /\bat\s+((?:[\d.]+\s*[A-Za-z]+\/s)|Unknown(?:\s+\S+)?)/i;
const YTDLP_PROGRESS_ETA = /\bETA\s+(\d+:\d+(?::\d+)?|Unknown)/i;
const SIZE_PREFIX_POWER: Record<string, number> = { k: 1, m: 2, g: 3, t: 4 };

export interface YtdlpProgressBytes {
  downloadedBytes: number;
  totalBytes: number;
}

function parseYtdlpSizeBytes(rawValue?: string, rawUnit?: string): number {
  if (!rawValue || !rawUnit) return 0;
  const value = Number.parseFloat(rawValue);
  const unit = rawUnit.toLowerCase();
  if (!Number.isFinite(value) || value <= 0) return 0;
  const match = unit === "b" ? null : /^([kmgt])(i?)b$/.exec(unit);
  if (unit !== "b" && !match) return 0;
  const multiplier = match ? (match[2] ? 1024 : 1000) ** SIZE_PREFIX_POWER[match[1]] : 1;
  const bytes = Math.round(value * multiplier);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0;
}

/**
 * Parse yt-dlp `--progress --newline` status lines, including HLS fragment lines such as
 * `[download]  12.3% of ~  1.45GiB at    3.21MiB/s ETA 05:12 (frag 45/365)`,
 * `at Unknown B/s`, `ETA Unknown`, and `HH:MM:SS` ETAs.
 * Converts binary IEC (`KiB`–`TiB`, 1024^n) and decimal SI (`KB`–`TB`, 1000^n) sizes to integer
 * bytes; returns `0`/`0` honestly for `N/A` or `Unknown` sizes without fabricating estimates.
 */
export function parseYtdlpProgressLine(line: string): {
  percent: number;
  speed: string;
  eta: string;
  downloadedBytes: number;
  totalBytes: number;
} | null {
  const percentMatch = YTDLP_PROGRESS_PERCENT.exec(line);
  if (!percentMatch) return null;
  const percent = Number.parseFloat(percentMatch[1]);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  const rawSpeed = YTDLP_PROGRESS_SPEED.exec(line)?.[1]?.trim() ?? "";
  const speed = rawSpeed.toLowerCase().startsWith("unknown")
    ? rawSpeed
    : rawSpeed.replace(/\s+/g, "");
  const eta = YTDLP_PROGRESS_ETA.exec(line)?.[1]?.trim() ?? "";
  const totalBytes = parseYtdlpSizeBytes(percentMatch[2], percentMatch[3]);
  const downloadedBytes =
    totalBytes > 0
      ? Math.min(totalBytes, Math.max(0, Math.round((percent / 100) * totalBytes)))
      : 0;
  return { percent, speed, eta, downloadedBytes, totalBytes };
}

export interface YtdlpDownloadResult {
  success: boolean;
  outputPath?: string;
  error?: string;
}

export interface YtdlpDownloadOptions {
  outputPath: string;
  format?: string;
  useProxy?: boolean;
  /** Optional pre-resolved scoped proxy URL (overrides default lookup when provided). */
  proxyUrl?: string | null;
  container?: "mkv" | "mp4";
  /** Optional yt-dlp `--limit-rate` cap in KB/s (minimum 64K when > 0). */
  limitRateKbps?: number;
  /** Optional 4th `bytes` argument carries parsed transfer sizes (`0`/`0` on `N/A` or `Unknown`). */
  onProgress?: (
    percent: number,
    speed: string,
    eta: string,
    bytes?: YtdlpProgressBytes
  ) => void | Promise<void>;
  /** Optional disk-space reservation callback invoked with remaining bytes once yt-dlp reports size. */
  reserveDiskSpace?: (remainingBytes: number) => Promise<void>;
  signal?: AbortSignal;
}

/** Download a stream half using yt-dlp with bounded stall detection and resilient progress reporting. */
export async function downloadVideo(
  url: string,
  options: YtdlpDownloadOptions
): Promise<YtdlpDownloadResult> {
  if (options.signal?.aborted) return { success: false, error: "Stream download interrupted" };
  if (!(await ensureYtdlpExists())) return { success: false, error: "yt-dlp not available" };

  const { ensureFfmpegExists, getFfmpegPath } = await import("./ffmpeg");
  if (!(await ensureFfmpegExists())) {
    return { success: false, error: "FFmpeg not available for stream remuxing" };
  }

  const ytdlpPath = await getConfiguredYtdlpPath();
  const proxyUrl =
    options.useProxy === false
      ? null
      : options.proxyUrl !== undefined
        ? options.proxyUrl
        : await getYtdlpProxyUrl(undefined, url);
  const proxySpawn = buildYtdlpProxySpawn(proxyUrl);
  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });

  const container = options.container || "mkv";
  const args = [
    ...buildBaseYtdlpArgs(),
    "--ffmpeg-location",
    getFfmpegPath(),
    "-o",
    options.outputPath,
    "--no-playlist",
    "--no-warnings",
    "--socket-timeout",
    "30",
    "--progress",
    "--newline",
    "-f",
    options.format || "bestvideo+bestaudio/best",
    "--merge-output-format",
    container,
    "--remux-video",
    container,
  ];
  args.push(...proxySpawn.args);
  if (options.limitRateKbps && options.limitRateKbps > 0) {
    const rateKbps = Math.max(MIN_HLS_LIMIT_RATE_KBPS, Math.trunc(options.limitRateKbps));
    args.push("--limit-rate", `${rateKbps}K`);
  }
  args.push("--", url);

  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ success: false, error: "Stream download interrupted" });
      return;
    }
    logger.info("yt-dlp", "Starting stream download");
    const proc = spawn(ytdlpPath, args, {
      detached: process.platform !== "win32",
      windowsHide: true,
      env: { ...buildSafeChildEnv(), ...proxySpawn.env },
    });
    const owned = bindOwnedProcessAbort(proc, options.signal);

    type ParsedProgress = NonNullable<ReturnType<typeof parseYtdlpProgressLine>>;
    let lastProgressWarnAt = 0;
    let lastReportedPercent = -1;
    let lastReportedAt = 0;
    let pendingProgress: ParsedProgress | null = null;
    let progressInFlight: Promise<void> | null = null;
    let lastReservedRemaining = 0;
    let pendingReserveBytes = 0;
    let reservationInFlight: Promise<void> | null = null;
    let reservationError: string | null = null;
    let ended = false;
    let timedOutReason: "stall" | "wall_clock" | null = null;
    let stallTimer: ReturnType<typeof setTimeout>;
    const wallClockTimer = setTimeout(() => {
      timedOutReason = "wall_clock";
      owned.terminate();
    }, DOWNLOAD_MAX_WALL_CLOCK_MS);
    wallClockTimer.unref();
    const resetStallTimer = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        timedOutReason = "stall";
        owned.terminate();
      }, DOWNLOAD_STALL_TIMEOUT_MS);
    };
    resetStallTimer();

    const warnProgressError = () => {
      // Never kill a running yt-dlp transfer when progress persistence fails transiently.
      const now = Date.now();
      if (now - lastProgressWarnAt >= 10_000) {
        lastProgressWarnAt = now;
        logger.warn("yt-dlp", "Progress callback failed; continuing stream download");
      }
    };

    const shouldReportProgress = (parsed: ParsedProgress, now: number): boolean => {
      if (lastReportedPercent < 0) return true;
      if (parsed.percent >= 100 && lastReportedPercent < 100) return true;
      if (parsed.percent - lastReportedPercent >= PROGRESS_MIN_DELTA_PERCENT) return true;
      if (now - lastReportedAt >= PROGRESS_MIN_INTERVAL_MS) return true;
      return false;
    };

    const flushProgress = () => {
      if (progressInFlight || !pendingProgress || !options.onProgress) return;
      const next = pendingProgress;
      pendingProgress = null;
      lastReportedPercent = next.percent;
      lastReportedAt = Date.now();
      try {
        const result = options.onProgress(next.percent, next.speed, next.eta, {
          downloadedBytes: next.downloadedBytes,
          totalBytes: next.totalBytes,
        });
        if (result && typeof (result as PromiseLike<void>).then === "function") {
          progressInFlight = Promise.resolve(result)
            .catch(warnProgressError)
            .finally(() => {
              progressInFlight = null;
              if (pendingProgress) flushProgress();
            });
        }
      } catch {
        warnProgressError();
      }
    };

    const flushReservation = () => {
      if (
        ended ||
        reservationError ||
        reservationInFlight ||
        pendingReserveBytes <= 0 ||
        !options.reserveDiskSpace
      ) {
        return;
      }
      const nextBytes = pendingReserveBytes;
      pendingReserveBytes = 0;
      lastReservedRemaining = nextBytes;
      reservationInFlight = Promise.resolve()
        .then(() => options.reserveDiskSpace!(nextBytes))
        .catch((err) => {
          reservationError =
            err instanceof Error && err.message ? err.message : "Insufficient disk space";
          owned.terminate();
        })
        .finally(() => {
          reservationInFlight = null;
          if (!ended && !reservationError && pendingReserveBytes > 0) {
            flushReservation();
          }
        });
    };

    const maybeReserveDiskSpace = (parsed: ParsedProgress) => {
      if (!options.reserveDiskSpace || reservationError || parsed.totalBytes <= 0) return;
      const remaining = Math.max(0, parsed.totalBytes - parsed.downloadedBytes);
      if (remaining <= 0) return;
      const needsUpdate =
        lastReservedRemaining === 0 ||
        (remaining > lastReservedRemaining * 1.1 &&
          remaining - lastReservedRemaining >= 10 * 1024 * 1024);
      if (!needsUpdate) return;
      pendingReserveBytes = Math.max(pendingReserveBytes, remaining);
      flushReservation();
    };

    let stdoutBuffer = "";
    const enqueueProgressLine = (line: string) => {
      if (!options.onProgress && !options.reserveDiskSpace) return;
      const parsed = parseYtdlpProgressLine(line);
      if (!parsed) return;
      maybeReserveDiskSpace(parsed);
      if (!options.onProgress) return;
      const now = Date.now();
      if (!shouldReportProgress(parsed, now)) return;
      // Single-flight latest-wins gate: overwrite pending reading while a DB write is in flight.
      pendingProgress = parsed;
      flushProgress();
    };

    proc.stdout.on("data", (data) => {
      if (ended) return;
      resetStallTimer();
      if (!options.onProgress && !options.reserveDiskSpace) return;
      stdoutBuffer += data.toString();
      const lines = stdoutBuffer.split(/\r\n|\n|\r/);
      stdoutBuffer = lines.pop() ?? "";
      if (stdoutBuffer.length > MAX_STDOUT_LINE_BUFFER) stdoutBuffer = "";
      for (const line of lines) {
        enqueueProgressLine(line);
      }
    });

    proc.stderr.on("data", () => {
      if (ended) return;
      resetStallTimer();
    });

    proc.on("close", (code) => {
      void (async () => {
        clearTimeout(stallTimer);
        clearTimeout(wallClockTimer);
        if (ended) return;
        ended = true;
        if (stdoutBuffer) {
          enqueueProgressLine(stdoutBuffer);
          stdoutBuffer = "";
        }
        while (progressInFlight) {
          await progressInFlight;
        }
        while (reservationInFlight) {
          await reservationInFlight;
        }
        if (reservationError) {
          resolve({ success: false, error: reservationError });
          return;
        }
        if (timedOutReason || options.signal?.aborted) {
          resolve({
            success: false,
            error:
              timedOutReason === "wall_clock"
                ? "yt-dlp exceeded maximum 4-hour transfer duration"
                : timedOutReason === "stall"
                  ? "yt-dlp timed out after 10 minutes without output"
                  : "Stream download interrupted",
          });
          return;
        }
        if (code === 0) {
          const expectedOutput = options.outputPath.replace(/\.[^.]+$/, `.${container}`);
          const found =
            (await fs.access(expectedOutput).then(
              () => expectedOutput,
              () => null
            )) ??
            (await fs.access(options.outputPath).then(
              () => options.outputPath,
              () => null
            ));
          if (found) {
            logger.info("yt-dlp", `Download completed: ${found}`);
            resolve({ success: true, outputPath: found });
          } else {
            resolve({ success: false, error: "Output file not found after download" });
          }
        } else {
          logger.error("yt-dlp", `Download failed with code ${code}`);
          resolve({ success: false, error: `yt-dlp exited with code ${code}` });
        }
      })();
    });

    proc.on("error", (error) => {
      clearTimeout(stallTimer);
      clearTimeout(wallClockTimer);
      if (ended) return;
      ended = true;
      logger.error("yt-dlp", "Process error", describeError(error));
      resolve({ success: false, error: "yt-dlp process failed" });
    });
  });
}

function parseYtdlpSpeed(speedStr: string): number {
  const speedMatch = speedStr.match(/([\d.]+)\s*(\w+)\/s/);
  if (!speedMatch) return 0;
  const value = parseFloat(speedMatch[1]);
  const unit = speedMatch[2].toLowerCase();
  const multiplier = unit.includes("g")
    ? 1024 ** 3
    : unit.includes("m")
      ? 1024 ** 2
      : unit.includes("k")
        ? 1024
        : 1;
  const bytes = Math.round(value * multiplier);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0;
}

async function readFileSize(filePath: string): Promise<number> {
  try {
    const { size } = await fs.stat(filePath);
    return Number.isSafeInteger(size) && size > 0 ? size : 0;
  } catch {
    return 0;
  }
}

/**
 * Download HLS stream by fetching video and audio halves separately and muxing locally with FFmpeg.
 * Forwards monotonic `downloadedBytes` and refined cumulative `totalBytes` (>= `downloadedBytes`)
 * across video (0–85%) and audio (85–95%) phases so SABnzbd `mb`/`mbleft` counts down realistically;
 * keeps `0`/`0` when yt-dlp reports `N/A`/`Unknown`.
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
  secondaryAudio?: { url: string; language: string; title?: string },
  mkvMetadata?: MkvContainerMetadata,
  limitRateKbps?: number,
  reserveDiskSpace?: (remainingBytes: number) => Promise<void>,
  proxyUrl?: string | null
): Promise<YtdlpDownloadResult> {
  const tempDir = path.dirname(outputPath);
  const uid = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const videoTempPath = path.join(tempDir, `.hls-video-${uid}.mp4`);
  const audioTempPath = path.join(tempDir, `.hls-audio-${uid}.mp4`);
  const secondaryAudioTempPath = path.join(tempDir, `.hls-audio2-${uid}.mp4`);
  let videoOutputPath = videoTempPath;
  let audioOutputPath = audioTempPath;
  let secondaryAudioOutputPath: string | null = null;

  let lastOverallPercent = 0;
  let lastDownloadedBytes = 0;
  let lastTotalBytes = 0;
  let videoCompletedBytes = 0;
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
    const videoResult = await downloadVideo(hlsUrl, {
      outputPath: videoTempPath,
      container: "mp4",
      format: maxHeight
        ? `bestvideo[height<=${maxHeight}]/best[height<=${maxHeight}]`
        : "bestvideo/best",
      ...(limitRateKbps ? { limitRateKbps } : {}),
      ...(reserveDiskSpace ? { reserveDiskSpace } : {}),
      ...(proxyUrl !== undefined ? { proxyUrl } : {}),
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

    // Muxed HLS variants already carry both video and audio in the first download; skip the
    // redundant second yt-dlp pass when no separate primary or secondary audio track is needed.
    const ffmpegMod = await import("./ffmpeg");
    const videoAlreadyMuxed =
      !selectedAudio &&
      !secondaryAudio &&
      typeof ffmpegMod.probeFileHasAudioStream === "function" &&
      (await ffmpegMod.probeFileHasAudioStream(videoOutputPath, signal));

    if (videoAlreadyMuxed) {
      let remuxResult: { success: boolean; outputPath?: string; error?: string };
      if (container === "mkv") {
        remuxResult = await ffmpegMod.convertMp4ToMkv(
          videoOutputPath,
          outputPath,
          undefined,
          signal,
          [],
          mkvMetadata
        );
      } else {
        try {
          await fs.rename(videoOutputPath, outputPath);
          remuxResult = { success: true, outputPath };
        } catch (renameErr) {
          if ((renameErr as NodeJS.ErrnoException).code === "EXDEV") {
            await fs.copyFile(videoOutputPath, outputPath, fsConstants.COPYFILE_EXCL);
            remuxResult = { success: true, outputPath };
          } else {
            throw renameErr;
          }
        }
      }
      if (!remuxResult.success) {
        await fs.unlink(outputPath).catch(() => {});
        return { success: false, error: remuxResult.error };
      }
      if (onProgress) {
        const finalFileBytes =
          lastTotalBytes > 0 ? await readFileSize(remuxResult.outputPath ?? outputPath) : 0;
        const finalBytes =
          lastTotalBytes > 0 ? Math.max(finalFileBytes, lastTotalBytes, lastDownloadedBytes) : 0;
        await onProgress(100, finalBytes, finalBytes, 0).catch((error) => {
          logger.error("HLS", "Failed to report final progress", describeError(error));
        });
      }
      return { success: true, outputPath: remuxResult.outputPath };
    }

    const audioResult = await downloadVideo(selectedAudio?.url ?? hlsUrl, {
      outputPath: audioTempPath,
      container: "mp4",
      format: maxHeight ? `bestaudio/best[height<=${maxHeight}]` : "bestaudio/best",
      ...(limitRateKbps ? { limitRateKbps } : {}),
      ...(reserveDiskSpace ? { reserveDiskSpace } : {}),
      ...(proxyUrl !== undefined ? { proxyUrl } : {}),
      onProgress: forwardProgress(85, 10, "audio"),
      signal,
    });
    audioOutputPath = audioResult.outputPath ?? audioTempPath;
    if (!audioResult.success) return audioResult;

    // Optional original-language secondary track for dual-audio MKV; failures fall back cleanly to German.
    let secondaryMuxInput: { path: string; language: string; title?: string } | undefined;
    if (secondaryAudio && !signal?.aborted) {
      const secondaryResult = await downloadVideo(secondaryAudio.url, {
        outputPath: secondaryAudioTempPath,
        container: "mp4",
        format: "bestaudio/best",
        ...(limitRateKbps ? { limitRateKbps } : {}),
        ...(reserveDiskSpace ? { reserveDiskSpace } : {}),
        ...(proxyUrl !== undefined ? { proxyUrl } : {}),
        signal,
      });
      if (secondaryResult.success) {
        secondaryAudioOutputPath = secondaryResult.outputPath ?? secondaryAudioTempPath;
        secondaryMuxInput = {
          path: secondaryAudioOutputPath,
          language: secondaryAudio.language,
          ...(secondaryAudio.title ? { title: secondaryAudio.title } : {}),
        };
      } else if (
        secondaryResult.error === "Insufficient disk space" ||
        secondaryResult.error === "Unable to verify free disk space"
      ) {
        // Never proceed into a multi-GB FFmpeg mux when disk space is already exhausted.
        return secondaryResult;
      } else {
        logger.warn(
          "HLS",
          "Optional secondary original audio download failed; falling back to primary track",
          { language: secondaryAudio.language }
        );
      }
    }

    const { mergeVideoAudio } = ffmpegMod;
    const runMerge = (withSecondary: typeof secondaryMuxInput) => {
      const base = [videoOutputPath, audioOutputPath, outputPath, signal] as const;
      if (mkvMetadata) {
        return mergeVideoAudio(...base, true, selectedAudio?.language, withSecondary, mkvMetadata);
      }
      if (withSecondary) {
        return mergeVideoAudio(...base, true, selectedAudio?.language, withSecondary);
      }
      if (selectedAudio?.language) {
        return mergeVideoAudio(...base, true, selectedAudio.language);
      }
      return mergeVideoAudio(...base);
    };

    let mergeResult = await runMerge(secondaryMuxInput);
    if (!mergeResult.success && secondaryMuxInput && !signal?.aborted) {
      logger.warn(
        "HLS",
        "Optional dual-audio HLS mux failed; retrying single-track primary audio mux",
        { language: secondaryMuxInput.language }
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
    const prefixes = [`.hls-video-${uid}.`, `.hls-audio-${uid}.`, `.hls-audio2-${uid}.`];
    const entries = await fs.readdir(tempDir).catch(() => [] as string[]);
    const cleanupPaths = new Set([
      videoOutputPath,
      audioOutputPath,
      ...(secondaryAudioOutputPath ? [secondaryAudioOutputPath] : []),
      ...entries
        .filter((name) => prefixes.some((prefix) => name.startsWith(prefix)))
        .map((name) => path.join(tempDir, name)),
    ]);
    await Promise.all([...cleanupPaths].map((file) => fs.unlink(file).catch(() => {})));
  }
}
