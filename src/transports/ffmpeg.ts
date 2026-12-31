import { spawn } from "child_process";
import * as fs from "fs/promises";
import * as path from "path";
import type { MkvContainerMetadata, StagedSubtitleTrack } from "@/types/provider";
import { getToolBinaryPath } from "@/lib/env";
import { describeError, logger } from "@/lib/logger";
import { bindOwnedProcessAbort, buildSafeChildEnv } from "@/lib/owned-process";
import {
  buildConvertMp4ToMkvArgs,
  buildMergeVideoAudioArgs,
  buildMuxSubtitlesIntoMkvArgs,
  type AdditionalAudioArg,
} from "./ffmpeg-args";

const isWindows = process.platform === "win32";
const APP_DIR = process.cwd();
const FFMPEG_DIR = path.join(/*turbopackIgnore: true*/ APP_DIR, "ffmpeg");
const FFMPEG_PATH = path.join(FFMPEG_DIR, isWindows ? "ffmpeg.exe" : "ffmpeg");
/** Upper bound for stream-copy/mux invocations so a stalled FFmpeg process cannot hold a worker slot forever. */
const FFMPEG_PROCESS_TIMEOUT_MS = 30 * 60 * 1000;

function createBoundedSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal?.reason ?? new Error("Operation aborted"));
  if (signal?.aborted) {
    onParentAbort();
  } else if (signal) {
    signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error("FFmpeg timed out")), timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    },
  };
}

export function getFfmpegPath(): string {
  return getToolBinaryPath("ffmpeg") || FFMPEG_PATH;
}

/**
 * Verify that the configured FFmpeg binary is present locally.
 * Never downloads unverified mutable remote archives at runtime (CWE-494); containers bundle
 * FFmpeg at build time and native installations must provide `PINGUFUNK_FFMPEG_PATH` or `ffmpeg/ffmpeg`.
 */
export async function ensureFfmpegExists(): Promise<boolean> {
  const ffmpegPath = getFfmpegPath();
  try {
    await fs.access(ffmpegPath);
    return true;
  } catch {
    logger.error(
      "FFmpeg",
      "Binary not found; install FFmpeg locally or set PINGUFUNK_FFMPEG_PATH (automatic unverified download is disabled)"
    );
    return false;
  }
}

export interface ConversionResult {
  success: boolean;
  outputPath?: string;
  error?: string;
}

/** Copy streams unchanged while correcting the first audio track's ISO-639-2 language tag. */
export async function correctAudioLanguageTag(
  inputPath: string,
  outputPath: string,
  iso639_2: string,
  signal?: AbortSignal
): Promise<void> {
  if (!/^[a-z]{3}$/.test(iso639_2) || ["und", "mul", "zxx"].includes(iso639_2)) {
    throw new Error("Invalid audio language code");
  }
  const ffmpegPath = getFfmpegPath();
  await fs.access(ffmpegPath);
  const bounded = createBoundedSignal(signal, 10 * 60 * 1000);
  try {
    bounded.signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        /*turbopackIgnore: true*/ ffmpegPath,
        [
          "-nostdin",
          "-v",
          "error",
          "-protocol_whitelist",
          "file",
          "-i",
          inputPath,
          "-map",
          "0",
          "-map_metadata",
          "0",
          "-c",
          "copy",
          "-metadata:s:a:0",
          `language=${iso639_2}`,
          "-n",
          outputPath,
        ],
        {
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "ignore", "pipe"],
          env: buildSafeChildEnv(),
        }
      );
      bindOwnedProcessAbort(child, bounded.signal);
      child.stderr.on("data", () => {});
      child.once("error", () => reject(new Error("Audio language tagging failed")));
      child.once("close", (code) => {
        if (code === 0 && !bounded.signal.aborted) resolve();
        else reject(new Error("Audio language tagging failed"));
      });
    });
  } finally {
    bounded.cleanup();
  }
}

/** Copy streams unchanged while correcting the first audio track's language tag to German (`deu`). */
export function correctGermanAudioTag(
  inputPath: string,
  outputPath: string,
  signal?: AbortSignal
): Promise<void> {
  return correctAudioLanguageTag(inputPath, outputPath, "deu", signal);
}

export async function convertMp4ToMkv(
  mp4Path: string,
  mkvPath: string,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal,
  subtitles: StagedSubtitleTrack[] = [],
  mkvMetadata?: MkvContainerMetadata,
  additionalAudio?: AdditionalAudioArg,
  primaryAudioLanguage?: string
): Promise<ConversionResult> {
  // Ensure FFmpeg exists
  const ffmpegExists = await ensureFfmpegExists();
  if (!ffmpegExists) {
    return { success: false, error: "FFmpeg not available" };
  }

  // Check if source file exists
  try {
    await fs.access(mp4Path);
  } catch {
    return { success: false, error: `Source file not found: ${mp4Path}` };
  }

  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ success: false, error: "Conversion interrupted" });
      return;
    }
    const bounded = createBoundedSignal(signal, FFMPEG_PROCESS_TIMEOUT_MS);
    // Stream copy preserves source tracks without re-encoding; primary audio tag, optional
    // additional audio tracks, subtitles, and MKV container tags are muxed in one single pass.
    const args = buildConvertMp4ToMkvArgs(
      mp4Path,
      mkvPath,
      subtitles,
      mkvMetadata,
      additionalAudio,
      primaryAudioLanguage
    );

    logger.info("FFmpeg", `Starting conversion: ${mp4Path} -> ${mkvPath}`);
    const proc = spawn(/*turbopackIgnore: true*/ getFfmpegPath(), args, {
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: buildSafeChildEnv(),
    });
    bindOwnedProcessAbort(proc, bounded.signal);

    let stderr = "";
    let totalSeconds: number | null = null;

    proc.stderr.on("data", (data) => {
      const chunk = data.toString();
      stderr = (stderr + chunk).slice(-65536);

      // Cache Duration once outside the rolling 64 KB stderr tail so long remuxes keep reporting progress.
      if (totalSeconds === null) {
        const durationMatch = stderr.match(/Duration: (\d+):(\d+):(\d+)/);
        if (durationMatch) {
          totalSeconds =
            parseInt(durationMatch[1], 10) * 3600 +
            parseInt(durationMatch[2], 10) * 60 +
            parseInt(durationMatch[3], 10);
        }
      }

      if (totalSeconds !== null && totalSeconds > 0 && onProgress) {
        const timeMatch = chunk.match(/time=(\d+):(\d+):(\d+)/);
        if (timeMatch) {
          const currentSeconds =
            parseInt(timeMatch[1], 10) * 3600 +
            parseInt(timeMatch[2], 10) * 60 +
            parseInt(timeMatch[3], 10);
          const percent = Math.min(100, Math.round((currentSeconds / totalSeconds) * 100));
          onProgress(percent);
        }
      }
    });

    proc.on("close", (code) => {
      bounded.cleanup();
      if (code === 0 && !bounded.signal.aborted) {
        logger.info("FFmpeg", `Conversion completed: ${mkvPath}`);
        resolve({ success: true, outputPath: mkvPath });
      } else {
        logger.error("FFmpeg", `Conversion failed with code ${code}`);
        resolve({ success: false, error: `FFmpeg exited with code ${code}` });
      }
    });

    proc.on("error", (error) => {
      bounded.cleanup();
      logger.error("FFmpeg", "Process error", describeError(error));
      resolve({ success: false, error: "FFmpeg process failed" });
    });
  });
}

/** Losslessly mux staged SRT subtitle tracks (or chapters/cover/tags) into an existing MKV container. */
export async function muxSubtitlesIntoMkv(
  inputMkvPath: string,
  outputMkvPath: string,
  subtitles: StagedSubtitleTrack[],
  signal?: AbortSignal,
  mkvMetadata?: MkvContainerMetadata,
  existingSubtitleCount = 0
): Promise<ConversionResult> {
  const hasAttachments = Boolean(mkvMetadata?.coverArtPath || mkvMetadata?.chaptersFilePath);
  if (subtitles.length === 0 && !hasAttachments) {
    return { success: true, outputPath: inputMkvPath };
  }
  const ffmpegExists = await ensureFfmpegExists();
  if (!ffmpegExists) {
    return { success: false, error: "FFmpeg not available" };
  }
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ success: false, error: "Mux interrupted" });
      return;
    }
    const bounded = createBoundedSignal(signal, FFMPEG_PROCESS_TIMEOUT_MS);
    const args = buildMuxSubtitlesIntoMkvArgs(
      inputMkvPath,
      outputMkvPath,
      subtitles,
      mkvMetadata,
      existingSubtitleCount
    );
    const proc = spawn(/*turbopackIgnore: true*/ getFfmpegPath(), args, {
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: buildSafeChildEnv(),
    });
    bindOwnedProcessAbort(proc, bounded.signal);
    proc.stderr.on("data", () => {});
    proc.on("close", (code) => {
      bounded.cleanup();
      if (code === 0 && !bounded.signal.aborted) {
        resolve({ success: true, outputPath: outputMkvPath });
      } else {
        resolve({ success: false, error: `FFmpeg exited with code ${code}` });
      }
    });
    proc.on("error", () => {
      bounded.cleanup();
      resolve({ success: false, error: "FFmpeg process failed" });
    });
  });
}

/**
 * Mux a separately-downloaded video-only file and audio-only file (plus optional verified
 * original-language secondary audio track and lossless MKV metadata) into one output.
 */
export async function mergeVideoAudio(
  videoPath: string,
  audioPath: string,
  outputPath: string,
  signal?: AbortSignal,
  allowInstall = true,
  selectedAudioLanguage?: string,
  additionalAudio?: AdditionalAudioArg,
  mkvMetadata?: MkvContainerMetadata
): Promise<ConversionResult> {
  const ffmpegPath = getFfmpegPath();
  const ffmpegExists = allowInstall
    ? await ensureFfmpegExists()
    : await fs.access(ffmpegPath).then(
        () => true,
        () => false
      );
  if (!ffmpegExists) {
    return { success: false, error: "FFmpeg not available" };
  }

  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ success: false, error: "Mux interrupted" });
      return;
    }
    const bounded = createBoundedSignal(signal, FFMPEG_PROCESS_TIMEOUT_MS);
    const args = buildMergeVideoAudioArgs(
      videoPath,
      audioPath,
      outputPath,
      selectedAudioLanguage,
      additionalAudio,
      mkvMetadata
    );

    logger.info("FFmpeg", `Muxing video+audio: ${videoPath} + ${audioPath} -> ${outputPath}`);
    const proc = spawn(/*turbopackIgnore: true*/ ffmpegPath, args, {
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: buildSafeChildEnv(),
    });
    bindOwnedProcessAbort(proc, bounded.signal);

    proc.stderr.on("data", () => {});

    proc.on("close", (code) => {
      bounded.cleanup();
      if (code === 0 && !bounded.signal.aborted) {
        logger.info("FFmpeg", `Mux completed: ${outputPath}`);
        resolve({ success: true, outputPath });
      } else {
        logger.error("FFmpeg", `Mux failed with code ${code}`);
        resolve({ success: false, error: `FFmpeg exited with code ${code}` });
      }
    });

    proc.on("error", (error) => {
      bounded.cleanup();
      logger.error("FFmpeg", "Process error", describeError(error));
      resolve({ success: false, error: "FFmpeg process failed" });
    });
  });
}

function runFfmpegCommand(
  ffmpegPath: string,
  args: readonly string[],
  signal: AbortSignal
): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const proc = spawn(/*turbopackIgnore: true*/ ffmpegPath, [...args], {
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: buildSafeChildEnv(),
    });
    bindOwnedProcessAbort(proc, signal);
    proc.stderr.on("data", () => {});
    proc.once("close", (code) => resolve(code === 0 && !signal.aborted));
    proc.once("error", () => resolve(false));
  });
}

/**
 * Losslessly extract and concatenate kept time intervals (e.g. SponsorBlock `remove` mode)
 * using FFmpeg `-c copy` and the concat demuxer. Cleans up all temporary segment files on every
 * exit path so callers can safely retain the original muxed file if trimming fails.
 */
export async function trimMediaSegmentsLosslessly(
  inputPath: string,
  outputPath: string,
  keepRanges: ReadonlyArray<{ startSeconds: number; endSeconds: number }>,
  stagingDirectory: string,
  signal?: AbortSignal
): Promise<ConversionResult> {
  if (keepRanges.length === 0) {
    return { success: false, error: "No keep ranges provided" };
  }
  const ffmpegPath = getFfmpegPath();
  const exists = await fs.access(ffmpegPath).then(
    () => true,
    () => false
  );
  if (!exists) return { success: false, error: "FFmpeg not available" };

  const bounded = createBoundedSignal(signal, FFMPEG_PROCESS_TIMEOUT_MS);
  const ext = path.extname(inputPath) || ".mkv";
  const baseName = path.basename(inputPath, ext);
  const tempFiles: string[] = [];
  const concatListPath = path.join(stagingDirectory, `.${baseName}.sb-concat.txt`);

  try {
    const segmentPaths: string[] = [];
    for (let i = 0; i < keepRanges.length; i++) {
      bounded.signal.throwIfAborted();
      const range = keepRanges[i];
      const segPath = path.join(stagingDirectory, `.${baseName}.sb-seg-${i}${ext}`);
      tempFiles.push(segPath);
      const ok = await runFfmpegCommand(
        ffmpegPath,
        [
          "-nostdin",
          "-v",
          "error",
          "-protocol_whitelist",
          "file",
          "-ss",
          range.startSeconds.toFixed(3),
          "-to",
          range.endSeconds.toFixed(3),
          "-i",
          inputPath,
          "-map",
          "0",
          "-c",
          "copy",
          "-avoid_negative_ts",
          "make_zero",
          "-n",
          segPath,
        ],
        bounded.signal
      );
      if (!ok) {
        await fs.unlink(outputPath).catch(() => {});
        return { success: false, error: "FFmpeg segment trim failed" };
      }
      segmentPaths.push(segPath);
    }

    if (segmentPaths.length === 1) {
      await fs.rename(segmentPaths[0], outputPath);
      return { success: true, outputPath };
    }

    const listBody =
      segmentPaths.map((p) => `file '${p.replaceAll("'", "'\\''")}'`).join("\n") + "\n";
    tempFiles.push(concatListPath);
    await fs.writeFile(concatListPath, listBody, "utf8");

    const concatOk = await runFfmpegCommand(
      ffmpegPath,
      [
        "-nostdin",
        "-v",
        "error",
        "-f",
        "concat",
        "-safe",
        "0",
        "-protocol_whitelist",
        "file",
        "-i",
        concatListPath,
        "-map",
        "0",
        "-c",
        "copy",
        "-n",
        outputPath,
      ],
      bounded.signal
    );
    if (!concatOk) {
      await fs.unlink(outputPath).catch(() => {});
      return { success: false, error: "FFmpeg segment concat failed" };
    }
    return { success: true, outputPath };
  } catch {
    await fs.unlink(outputPath).catch(() => {});
    return { success: false, error: "FFmpeg segment trim failed" };
  } finally {
    bounded.cleanup();
    await Promise.all(tempFiles.map((file) => fs.unlink(file).catch(() => {})));
  }
}
