import { spawn } from "child_process";
import * as fs from "fs/promises";
import * as path from "path";
import { bindOwnedProcessAbort, buildSafeChildEnv } from "@/lib/owned-process";
import type { ProxyScope } from "@/lib/http-transport";
import { isLoopbackTestHttpUrl } from "@/lib/ip-safety";
import {
  buildBaseYtdlpArgs,
  ensureYtdlpExists,
  getConfiguredYtdlpPath,
  getYtdlpProxyUrl,
} from "@/lib/ytdlp-binary";
import { describeError, logger } from "@/lib/logger";
import { MIN_HLS_LIMIT_RATE_KBPS } from "@/lib/bandwidth-policy";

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

export function parseYtdlpSpeed(speedStr: string): number {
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

export async function readFileSize(filePath: string): Promise<number> {
  try {
    const { size } = await fs.stat(filePath);
    return Number.isSafeInteger(size) && size > 0 ? size : 0;
  } catch {
    return 0;
  }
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
  proxyScope?: ProxyScope;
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
    options.useProxy !== false ? await getYtdlpProxyUrl(options.proxyScope ?? "hls") : null;
  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });

  const container = options.container || "mkv";
  let allowLoopbackHttp = false;
  try {
    allowLoopbackHttp = isLoopbackTestHttpUrl(new URL(url));
  } catch {
    allowLoopbackHttp = false;
  }
  const ffmpegProtocolWhitelist = allowLoopbackHttp
    ? "ffmpeg_i:-protocol_whitelist http,https,tls,tcp,crypto"
    : "ffmpeg_i:-protocol_whitelist https,tls,tcp,crypto";
  const args = [
    ...buildBaseYtdlpArgs(),
    "--downloader-args",
    ffmpegProtocolWhitelist,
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
    // Pass any proxy URL via cleaned child env (`HTTP_PROXY`/`HTTPS_PROXY`), never via CLI `--proxy`.
    const proc = spawn(ytdlpPath, args, {
      detached: process.platform !== "win32",
      windowsHide: true,
      env: buildSafeChildEnv(process.env, { proxyUrl }),
    });
    const owned = bindOwnedProcessAbort(proc, options.signal);

    type ParsedProgress = NonNullable<ReturnType<typeof parseYtdlpProgressLine>>;
    let lastProgressWarnAt = 0;
    let lastReportedPercent = -1;
    let lastReportedAt = 0;
    let pendingProgress: ParsedProgress | null = null;
    let progressInFlight: Promise<void> | null = null;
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

    let stdoutBuffer = "";
    const enqueueProgressLine = (line: string) => {
      if (!options.onProgress) return;
      const parsed = parseYtdlpProgressLine(line);
      if (!parsed) return;
      const now = Date.now();
      if (!shouldReportProgress(parsed, now)) return;
      // Single-flight latest-wins gate: overwrite pending reading while a DB write is in flight.
      pendingProgress = parsed;
      flushProgress();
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
