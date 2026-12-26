import { spawn } from "child_process";
import * as fs from "fs/promises";
import * as path from "path";
import type { MkvContainerMetadata, StagedSubtitleTrack } from "@/types/provider";
import { getToolBinaryPath } from "@/lib/env";
import { describeError, logger } from "@/lib/logger";
import { bindOwnedProcessAbort } from "@/lib/owned-process";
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

/** Copy streams unchanged while correcting the first audio track's language tag. */
export async function correctGermanAudioTag(
  inputPath: string,
  outputPath: string,
  signal?: AbortSignal
): Promise<void> {
  const ffmpegPath = getFfmpegPath();
  await fs.access(ffmpegPath);
  const bounded = AbortSignal.any([
    ...(signal ? [signal] : []),
    AbortSignal.timeout(10 * 60 * 1000),
  ]);
  bounded.throwIfAborted();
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
        "language=deu",
        "-n",
        outputPath,
      ],
      { detached: process.platform !== "win32", windowsHide: true }
    );
    bindOwnedProcessAbort(child, bounded);
    child.stderr.on("data", () => {});
    child.once("error", () => reject(new Error("Audio language tagging failed")));
    child.once("close", (code) => {
      if (code === 0 && !bounded.aborted) resolve();
      else reject(new Error("Audio language tagging failed"));
    });
  });
}

export async function convertMp4ToMkv(
  mp4Path: string,
  mkvPath: string,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal,
  subtitles: StagedSubtitleTrack[] = [],
  mkvMetadata?: MkvContainerMetadata,
  secondaryAudio?: SecondaryAudioInput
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
    // Stream copy preserves source tracks without re-encoding; optional secondary audio,
    // subtitles, and sanitized MKV container tags are muxed in the same pass.
    const args = buildConvertMp4ToMkvArgs(mp4Path, mkvPath, subtitles, mkvMetadata, secondaryAudio);

    logger.info("FFmpeg", `Starting conversion: ${mp4Path} -> ${mkvPath}`);
    const proc = spawn(/*turbopackIgnore: true*/ getFfmpegPath(), args, {
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    bindOwnedProcessAbort(proc, signal);

    let stderr = "";

    proc.stderr.on("data", (data) => {
      stderr = (stderr + data.toString()).slice(-65536);

      // Parse progress from FFmpeg output
      // FFmpeg outputs progress to stderr
      const durationMatch = stderr.match(/Duration: (\d+):(\d+):(\d+)/);
      const timeMatch = data.toString().match(/time=(\d+):(\d+):(\d+)/);

      if (durationMatch && timeMatch && onProgress) {
        const totalSeconds =
          parseInt(durationMatch[1]) * 3600 +
          parseInt(durationMatch[2]) * 60 +
          parseInt(durationMatch[3]);
        const currentSeconds =
          parseInt(timeMatch[1]) * 3600 + parseInt(timeMatch[2]) * 60 + parseInt(timeMatch[3]);

        if (totalSeconds > 0) {
          const percent = Math.min(100, Math.round((currentSeconds / totalSeconds) * 100));
          onProgress(percent);
        }
      }
    });

    proc.on("close", (code) => {
      void (async () => {
        if (code === 0 && !signal?.aborted) {
          logger.info("FFmpeg", `Conversion completed: ${mkvPath}`);

          // Delete original MP4 file
          try {
            await fs.unlink(mp4Path);
            logger.info("FFmpeg", `Deleted original file: ${mp4Path}`);
          } catch (error) {
            logger.warn("FFmpeg", "Could not delete original file", describeError(error));
          }

          resolve({ success: true, outputPath: mkvPath });
        } else {
          logger.error("FFmpeg", `Conversion failed with code ${code}`);
          resolve({ success: false, error: `FFmpeg exited with code ${code}` });
        }
      })();
    });

    proc.on("error", (error) => {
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
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ success: false, error: "Mux interrupted" });
      return;
    }
    const args = buildMuxSubtitlesIntoMkvArgs(inputMkvPath, outputMkvPath, subtitles, mkvMetadata);
    const proc = spawn(/*turbopackIgnore: true*/ getFfmpegPath(), args, {
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    bindOwnedProcessAbort(proc, signal);
    proc.stderr.on("data", () => {});
    proc.on("close", (code) => {
      if (code === 0 && !signal?.aborted) {
        resolve({ success: true, outputPath: outputMkvPath });
      } else {
        resolve({ success: false, error: `FFmpeg exited with code ${code}` });
      }
    });
    proc.on("error", () => {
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
    });
    bindOwnedProcessAbort(proc, signal);

    proc.stderr.on("data", () => {});

    proc.on("close", (code) => {
      if (code === 0 && !signal?.aborted) {
        logger.info("FFmpeg", `Mux completed: ${outputPath}`);
        resolve({ success: true, outputPath });
      } else {
        logger.error("FFmpeg", `Mux failed with code ${code}`);
        resolve({ success: false, error: `FFmpeg exited with code ${code}` });
      }
    });

    proc.on("error", (error) => {
      logger.error("FFmpeg", "Process error", describeError(error));
      resolve({ success: false, error: "FFmpeg process failed" });
    });
  });
}
