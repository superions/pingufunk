import { spawn } from "child_process";
import * as fs from "fs/promises";
import * as path from "path";
import { bindOwnedProcessAbort } from "@/server/owned-process";
import { ensureYtdlpExists, getConfiguredYtdlpPath, getYtdlpProxyUrl } from "@/server/ytdlp-binary";
import { logger } from "@/lib/logger";
import { MIN_HLS_LIMIT_RATE_KBPS } from "@/lib/bandwidth-policy";
import type { MkvContainerMetadata } from "@/types/provider";

export { isHlsUrl } from "@/lib/stream-url";

const DOWNLOAD_STALL_TIMEOUT_MS = 10 * 60_000;
const MAX_STDOUT_LINE_BUFFER = 65_536;
const YTDLP_PROGRESS_PERCENT =
  /\[download\]\s+(\d+(?:\.\d+)?)%\s+of\s+(?:~\s*)?(?:[\d.]+\s*[A-Za-z]+|N\/A|Unknown)/i;
const YTDLP_PROGRESS_SPEED = /\bat\s+((?:[\d.]+\s*[A-Za-z]+\/s)|Unknown(?:\s+\S+)?)/i;
const YTDLP_PROGRESS_ETA = /\bETA\s+(\d+:\d+(?::\d+)?|Unknown)/i;

/**
 * Parse yt-dlp `--progress --newline` status lines, including HLS fragment lines such as
 * `[download]  12.3% of ~  1.45GiB at    3.21MiB/s ETA 05:12 (frag 45/365)`,
 * `at Unknown B/s`, `ETA Unknown`, and `HH:MM:SS` ETAs.
 */
function parseYtdlpProgressLine(
  line: string
): { percent: number; speed: string; eta: string } | null {
  const percentMatch = YTDLP_PROGRESS_PERCENT.exec(line);
  if (!percentMatch) return null;
  const percent = Number.parseFloat(percentMatch[1]);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  const rawSpeed = YTDLP_PROGRESS_SPEED.exec(line)?.[1]?.trim() ?? "";
  const speed = rawSpeed.toLowerCase().startsWith("unknown")
    ? rawSpeed
    : rawSpeed.replace(/\s+/g, "");
  const eta = YTDLP_PROGRESS_ETA.exec(line)?.[1]?.trim() ?? "";
  return { percent, speed, eta };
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
  container?: "mkv" | "mp4";
  /** Optional yt-dlp `--limit-rate` cap in KB/s (minimum 64K when > 0). */
  limitRateKbps?: number;
  onProgress?: (percent: number, speed: string, eta: string) => void | Promise<void>;
  signal?: AbortSignal;
}

/** Download a stream half using yt-dlp with bounded stall detection and resilient progress reporting. */
export async function downloadVideo(
  url: string,
  options: YtdlpDownloadOptions
): Promise<YtdlpDownloadResult> {
  if (options.signal?.aborted) return { success: false, error: "Stream download interrupted" };
  const ytdlpExists = await ensureYtdlpExists();
  if (!ytdlpExists) {
    return { success: false, error: "yt-dlp not available" };
  }

  const { ensureFfmpegExists, getFfmpegPath } = await import("@/server/ffmpeg");
  if (!(await ensureFfmpegExists())) {
    return { success: false, error: "FFmpeg not available for stream remuxing" };
  }

  const ytdlpPath = await getConfiguredYtdlpPath();
  const proxyUrl = options.useProxy !== false ? await getYtdlpProxyUrl() : null;

  const outputDir = path.dirname(options.outputPath);
  await fs.mkdir(outputDir, { recursive: true });

  const args = [
    "--ffmpeg-location",
    getFfmpegPath(),
    "-o",
    options.outputPath,
    "--no-playlist",
    "--no-warnings",
    "--progress",
    "--newline",
  ];

  args.push("-f", options.format || "bestvideo+bestaudio/best");
  args.push(
    "--merge-output-format",
    options.container || "mkv",
    "--remux-video",
    options.container || "mkv"
  );

  if (proxyUrl) {
    args.push("--proxy", proxyUrl);
  }
  if (options.limitRateKbps && options.limitRateKbps > 0) {
    const rateKbps = Math.max(MIN_HLS_LIMIT_RATE_KBPS, Math.trunc(options.limitRateKbps));
    args.push("--limit-rate", `${rateKbps}K`);
  }
  args.push(url);

  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ success: false, error: "Stream download interrupted" });
      return;
    }
    console.log("[yt-dlp] Starting stream download");
    const proc = spawn(ytdlpPath, args, {
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const owned = bindOwnedProcessAbort(proc, options.signal);

    let progressUpdates = Promise.resolve();
    let lastProgressWarnAt = 0;
    let ended = false;
    let timedOut = false;
    let stallTimer: ReturnType<typeof setTimeout>;
    const resetStallTimer = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        timedOut = true;
        owned.terminate();
      }, DOWNLOAD_STALL_TIMEOUT_MS);
    };
    resetStallTimer();

    let stdoutBuffer = "";
    const enqueueProgressLine = (line: string) => {
      if (!options.onProgress) return;
      const parsed = parseYtdlpProgressLine(line);
      if (!parsed) return;
      progressUpdates = progressUpdates
        .then(() => options.onProgress?.(parsed.percent, parsed.speed, parsed.eta))
        .catch(() => {
          // Never kill a running yt-dlp transfer when progress persistence fails transiently.
          const now = Date.now();
          if (now - lastProgressWarnAt >= 10_000) {
            lastProgressWarnAt = now;
            console.warn("[yt-dlp] Progress callback failed; continuing stream download");
          }
        });
    };

    proc.stdout.on("data", (data) => {
      if (ended) return;
      resetStallTimer();
      if (!options.onProgress) return;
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
        if (ended) return;
        ended = true;
        if (stdoutBuffer) {
          enqueueProgressLine(stdoutBuffer);
          stdoutBuffer = "";
        }
        await progressUpdates;
        if (timedOut || options.signal?.aborted) {
          resolve({
            success: false,
            error: timedOut
              ? "yt-dlp timed out after 10 minutes without output"
              : "Stream download interrupted",
          });
          return;
        }
        if (code === 0) {
          const expectedOutput = options.outputPath.replace(
            /\.[^.]+$/,
            `.${options.container || "mkv"}`
          );
          try {
            await fs.access(expectedOutput);
            console.log(`[yt-dlp] Download completed: ${expectedOutput}`);
            resolve({ success: true, outputPath: expectedOutput });
          } catch {
            try {
              await fs.access(options.outputPath);
              console.log(`[yt-dlp] Download completed: ${options.outputPath}`);
              resolve({ success: true, outputPath: options.outputPath });
            } catch {
              resolve({ success: false, error: "Output file not found after download" });
            }
          }
        } else {
          console.error(`[yt-dlp] Download failed with code ${code}`);
          resolve({ success: false, error: `yt-dlp exited with code ${code}` });
        }
      })();
    });

    proc.on("error", () => {
      clearTimeout(stallTimer);
      if (ended) return;
      ended = true;
      console.error("[yt-dlp] Process error");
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

/**
 * Download HLS stream by fetching video and audio halves separately and muxing locally with FFmpeg.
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
  _container: "mkv" | "mp4" = "mkv",
  maxHeight?: 480 | 720 | 1080,
  signal?: AbortSignal,
  selectedAudio?: { url: string; language?: string },
  secondaryAudio?: { url: string; language: string; title?: string },
  mkvMetadata?: MkvContainerMetadata,
  limitRateKbps?: number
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
  const forwardProgress =
    (base: number, span: number) => async (percent: number, speedStr: string) => {
      if (!onProgress) return;
      const overall = base + (percent / 100) * span;
      if (overall <= lastOverallPercent) return;
      lastOverallPercent = overall;
      await onProgress(overall, 0, 0, parseYtdlpSpeed(speedStr));
    };

  try {
    const videoResult = await downloadVideo(hlsUrl, {
      outputPath: videoTempPath,
      container: "mp4",
      format: maxHeight
        ? `bestvideo[height<=${maxHeight}]/best[height<=${maxHeight}]`
        : "bestvideo/best",
      ...(limitRateKbps ? { limitRateKbps } : {}),
      onProgress: forwardProgress(0, 85),
      signal,
    });
    videoOutputPath = videoResult.outputPath ?? videoTempPath;
    if (!videoResult.success) {
      return videoResult;
    }

    const audioResult = await downloadVideo(selectedAudio?.url ?? hlsUrl, {
      outputPath: audioTempPath,
      container: "mp4",
      format: maxHeight ? `bestaudio/best[height<=${maxHeight}]` : "bestaudio/best",
      ...(limitRateKbps ? { limitRateKbps } : {}),
      onProgress: forwardProgress(85, 10),
      signal,
    });
    audioOutputPath = audioResult.outputPath ?? audioTempPath;
    if (!audioResult.success) {
      return audioResult;
    }

    // Optional original-language secondary track for dual-audio MKV; failures fall back cleanly to German.
    let secondaryMuxInput: { path: string; language: string; title?: string } | undefined;
    if (secondaryAudio && !signal?.aborted) {
      const secondaryResult = await downloadVideo(secondaryAudio.url, {
        outputPath: secondaryAudioTempPath,
        container: "mp4",
        format: "bestaudio/best",
        ...(limitRateKbps ? { limitRateKbps } : {}),
        signal,
      });
      if (secondaryResult.success) {
        secondaryAudioOutputPath = secondaryResult.outputPath ?? secondaryAudioTempPath;
        secondaryMuxInput = {
          path: secondaryAudioOutputPath,
          language: secondaryAudio.language,
          ...(secondaryAudio.title ? { title: secondaryAudio.title } : {}),
        };
      } else {
        logger.warn(
          "HLS",
          "Optional secondary original audio download failed; falling back to primary track",
          {
            language: secondaryAudio.language,
          }
        );
      }
    }

    const { mergeVideoAudio } = await import("@/server/ffmpeg");
    const runMerge = (withSecondary: typeof secondaryMuxInput) =>
      mkvMetadata
        ? mergeVideoAudio(
            videoOutputPath,
            audioOutputPath,
            outputPath,
            signal,
            true,
            selectedAudio?.language,
            withSecondary,
            mkvMetadata
          )
        : withSecondary
          ? mergeVideoAudio(
              videoOutputPath,
              audioOutputPath,
              outputPath,
              signal,
              true,
              selectedAudio?.language,
              withSecondary
            )
          : selectedAudio?.language
            ? mergeVideoAudio(
                videoOutputPath,
                audioOutputPath,
                outputPath,
                signal,
                true,
                selectedAudio.language
              )
            : mergeVideoAudio(videoOutputPath, audioOutputPath, outputPath, signal);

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
      await onProgress(100, 0, 0, 0).catch(() => {
        console.error("[downloadHlsStream] Failed to report final progress");
      });
    }

    return { success: true, outputPath: mergeResult.outputPath };
  } catch {
    console.error("[downloadHlsStream] Failed");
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
