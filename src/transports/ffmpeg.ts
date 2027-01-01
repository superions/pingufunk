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
  type SecondaryAudioInput,
} from "./ffmpeg-args";

export type { SecondaryAudioInput };

const isWindows = process.platform === "win32";
const APP_DIR = process.cwd();
const FFMPEG_DIR = path.join(/*turbopackIgnore: true*/ APP_DIR, "ffmpeg");
const FFMPEG_PATH = path.join(FFMPEG_DIR, isWindows ? "ffmpeg.exe" : "ffmpeg");
/** Upper bound for stream-copy/mux invocations so a stalled FFmpeg process cannot hold a worker slot forever. */
const FFMPEG_PROCESS_TIMEOUT_MS = 30 * 60 * 1000;
const FFPROBE_PROCESS_TIMEOUT_MS = 10_000;
const MAX_FFPROBE_STDOUT_BYTES = 64 * 1024;
const ISO_639_2_LANGUAGE_PATTERN = /^[a-z]{3}$/;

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

function getFfprobeBinaryPath(): string {
  return (
    getToolBinaryPath("ffprobe") ||
    path.join(path.dirname(getFfmpegPath()), isWindows ? "ffprobe.exe" : "ffprobe")
  );
}

/**
 * Probe whether a local downloaded media file already contains both a video and an audio stream
 * (e.g. a muxed HLS variant). Fails closed (`false`) if `ffprobe` is missing, times out, or errors.
 */
export async function probeFileHasAudioStream(
  filePath: string,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) return false;
  const ffprobePath = getFfprobeBinaryPath();
  if (!path.isAbsolute(ffprobePath)) return false;
  try {
    await fs.access(ffprobePath);
  } catch {
    return false;
  }
  const bounded = createBoundedSignal(signal, FFPROBE_PROCESS_TIMEOUT_MS);
  try {
    return await new Promise<boolean>((resolve) => {
      if (bounded.signal.aborted) {
        resolve(false);
        return;
      }
      const child = spawn(
        /*turbopackIgnore: true*/ ffprobePath,
        [
          "-v",
          "error",
          "-protocol_whitelist",
          "file",
          "-show_entries",
          "stream=codec_type",
          "-of",
          "json",
          filePath,
        ],
        {
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
          env: buildSafeChildEnv(),
        }
      );
      bindOwnedProcessAbort(child, bounded.signal);
      let stdout = "";
      let overflowed = false;
      child.stdout.on("data", (chunk: Buffer | string) => {
        if (overflowed) return;
        const text = chunk.toString();
        if (stdout.length + text.length > MAX_FFPROBE_STDOUT_BYTES) {
          overflowed = true;
          return;
        }
        stdout += text;
      });
      child.once("error", () => resolve(false));
      child.once("close", (code) => {
        if (code !== 0 || bounded.signal.aborted || overflowed) {
          resolve(false);
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as { streams?: unknown };
          if (!Array.isArray(parsed.streams)) {
            resolve(false);
            return;
          }
          let hasVideo = false;
          let hasAudio = false;
          for (const stream of parsed.streams) {
            if (!stream || typeof stream !== "object") continue;
            const codecType = (stream as { codec_type?: unknown }).codec_type;
            if (codecType === "video") hasVideo = true;
            if (codecType === "audio") hasAudio = true;
          }
          resolve(hasVideo && hasAudio);
        } catch {
          resolve(false);
        }
      });
    });
  } finally {
    bounded.cleanup();
  }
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

/** Copy streams unchanged while correcting the first audio track's ISO 639-2 language tag. */
export async function correctAudioTrackLanguage(
  inputPath: string,
  outputPath: string,
  languageIso639_2: string,
  signal?: AbortSignal
): Promise<void> {
  if (!ISO_639_2_LANGUAGE_PATTERN.test(languageIso639_2)) {
    throw new Error("Invalid ISO 639-2 audio language tag");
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
          `language=${languageIso639_2}`,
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

/** Count embedded subtitle streams via ffprobe so newly muxed SRT metadata indexes never collide. */
async function probeSubtitleStreamCount(filePath: string, signal?: AbortSignal): Promise<number> {
  if (signal?.aborted) return 0;
  const ffprobePath = getFfprobeBinaryPath();
  if (!path.isAbsolute(ffprobePath)) return 0;
  try {
    await fs.access(ffprobePath);
  } catch {
    return 0;
  }
  const bounded = createBoundedSignal(signal, FFPROBE_PROCESS_TIMEOUT_MS);
  try {
    return await new Promise<number>((resolve) => {
      if (bounded.signal.aborted) {
        resolve(0);
        return;
      }
      let settled = false;
      let stdout = "";
      let overflowed = false;
      const finish = (value: number) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const proc = spawn(
        /*turbopackIgnore: true*/ ffprobePath,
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
          filePath,
        ],
        {
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
          env: buildSafeChildEnv(),
        }
      );
      bindOwnedProcessAbort(proc, bounded.signal);
      proc.stdout?.on("data", (chunk: Buffer | string) => {
        if (overflowed) return;
        const text = chunk.toString();
        if (stdout.length + text.length > MAX_FFPROBE_STDOUT_BYTES) {
          overflowed = true;
          return;
        }
        stdout += text;
      });
      proc.once("error", () => finish(0));
      proc.once("close", (code) => {
        if (code !== 0 || bounded.signal.aborted || overflowed) {
          finish(0);
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as { streams?: unknown };
          finish(Array.isArray(parsed.streams) ? parsed.streams.length : 0);
        } catch {
          finish(0);
        }
      });
    });
  } finally {
    bounded.cleanup();
  }
}

export async function convertMp4ToMkv(
  mp4Path: string,
  mkvPath: string,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal,
  subtitles: StagedSubtitleTrack[] = [],
  mkvMetadata?: MkvContainerMetadata,
  secondaryAudio?: SecondaryAudioInput,
  primaryAudioLanguage?: string | null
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
    // Stream copy preserves source tracks without re-encoding; optional secondary audio,
    // primary audio language tag, subtitles, and sanitized MKV container tags are muxed in one pass.
    // The caller (`job-runner.ts`) owns deleting `mp4Path` after the converted file moves safely.
    const args = buildConvertMp4ToMkvArgs(
      mp4Path,
      mkvPath,
      subtitles,
      mkvMetadata,
      secondaryAudio,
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

/** Losslessly mux staged SRT subtitle tracks into an existing MKV container while preserving tags. */
export async function muxSubtitlesIntoMkv(
  inputMkvPath: string,
  outputMkvPath: string,
  subtitles: StagedSubtitleTrack[],
  signal?: AbortSignal,
  mkvMetadata?: MkvContainerMetadata
): Promise<ConversionResult> {
  if (subtitles.length === 0) return { success: true, outputPath: inputMkvPath };
  const ffmpegExists = await ensureFfmpegExists();
  if (!ffmpegExists) {
    return { success: false, error: "FFmpeg not available" };
  }
  const existingSubtitleCount = await probeSubtitleStreamCount(inputMkvPath, signal);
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
  secondaryAudio?: SecondaryAudioInput,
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
      secondaryAudio,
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
