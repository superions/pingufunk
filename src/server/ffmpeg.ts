import { spawn } from "child_process";
import * as fs from "fs/promises";
import * as path from "path";
import { createWriteStream } from "fs";
import { pipeline } from "stream/promises";
import { writesEnabled } from "@/lib/write-gate";
import { normalizeLanguageIso639_2 } from "@/lib/languages";
import { bindOwnedProcessAbort } from "./owned-process";
import type { StagedSubtitleTrack } from "./subtitles";

const isWindows = process.platform === "win32";
const APP_DIR = process.cwd();
const FFMPEG_DIR = path.join(APP_DIR, "ffmpeg");
const FFMPEG_PATH = path.join(FFMPEG_DIR, isWindows ? "ffmpeg.exe" : "ffmpeg");

// FFmpeg download URLs
const FFMPEG_WINDOWS_URL = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip";
const FFMPEG_LINUX_URL =
  "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz";

export function getFfmpegPath(): string {
  return FFMPEG_PATH;
}

export async function ensureFfmpegExists(): Promise<boolean> {
  try {
    await fs.access(FFMPEG_PATH);
    console.log(`[FFmpeg] Already exists at ${FFMPEG_PATH}`);
    return true;
  } catch {
    if (!writesEnabled()) return false;
    // FFmpeg doesn't exist, need to download
    console.log(`[FFmpeg] Not found at ${FFMPEG_PATH}. Starting download...`);
    return downloadFfmpeg();
  }
}

async function downloadFfmpeg(): Promise<boolean> {
  const downloadUrl = isWindows ? FFMPEG_WINDOWS_URL : FFMPEG_LINUX_URL;
  const tempFileName = isWindows ? "ffmpeg.zip" : "ffmpeg.tar.xz";
  const tempFilePath = path.join(APP_DIR, tempFileName);

  try {
    // Create ffmpeg directory
    await fs.mkdir(FFMPEG_DIR, { recursive: true });

    // Download FFmpeg
    console.log(`[FFmpeg] Downloading from ${downloadUrl}`);
    const response = await fetch(downloadUrl);

    if (!response.ok || !response.body) {
      throw new Error(`Failed to download FFmpeg: ${response.statusText}`);
    }

    // Save to temp file
    const fileStream = createWriteStream(tempFilePath);
    await pipeline(response.body, fileStream);
    console.log(`[FFmpeg] Downloaded to ${tempFilePath}`);

    // Extract based on OS
    if (isWindows) {
      await extractZip(tempFilePath, FFMPEG_DIR);
    } else {
      await extractTarXz(tempFilePath, FFMPEG_DIR);
    }

    // Verify FFmpeg exists
    await fs.access(FFMPEG_PATH);
    console.log(`[FFmpeg] Successfully installed at ${FFMPEG_PATH}`);

    return true;
  } catch {
    console.error("[FFmpeg] Error during download/extraction");
    return false;
  } finally {
    // Cleanup temp file
    try {
      await fs.unlink(tempFilePath);
    } catch {
      // Ignore cleanup errors
    }
  }
}

async function extractZip(zipPath: string, destDir: string): Promise<void> {
  // Use unzip command on Windows via PowerShell or use a library
  // For simplicity, we'll use PowerShell's Expand-Archive
  return new Promise((resolve, reject) => {
    const extractDir = path.join(destDir, "extracted");

    const proc = spawn("powershell", [
      "-Command",
      `Expand-Archive -Path "${zipPath}" -DestinationPath "${extractDir}" -Force`,
    ]);

    proc.on("close", (code) => {
      void (async () => {
        if (code !== 0) {
          reject(new Error(`Unzip failed with code ${code}`));
          return;
        }

        try {
          // Find ffmpeg.exe in extracted files
          const ffmpegExe = await findFile(extractDir, "ffmpeg.exe");
          if (ffmpegExe) {
            await fs.rename(ffmpegExe, FFMPEG_PATH);
            console.log(`[FFmpeg] Moved to ${FFMPEG_PATH}`);
          }

          // Cleanup extracted directory
          await fs.rm(extractDir, { recursive: true, force: true });
          resolve();
        } catch (err) {
          reject(err);
        }
      })();
    });

    proc.on("error", reject);
  });
}

async function extractTarXz(tarPath: string, destDir: string): Promise<void> {
  const extractDir = path.join(destDir, "extracted");
  await fs.mkdir(extractDir, { recursive: true });

  return new Promise((resolve, reject) => {
    const proc = spawn("tar", ["-xf", tarPath, "-C", extractDir]);

    proc.on("close", (code) => {
      void (async () => {
        if (code !== 0) {
          reject(new Error(`Tar extraction failed with code ${code}`));
          return;
        }

        try {
          // Find ffmpeg binary in extracted files
          const ffmpegBin = await findFile(extractDir, "ffmpeg");
          if (ffmpegBin) {
            await fs.rename(ffmpegBin, FFMPEG_PATH);
            console.log(`[FFmpeg] Moved to ${FFMPEG_PATH}`);

            // Make executable
            await fs.chmod(FFMPEG_PATH, 0o755);
            console.log(`[FFmpeg] Set executable permissions`);
          }

          // Cleanup extracted directory
          await fs.rm(extractDir, { recursive: true, force: true });
          resolve();
        } catch (err) {
          reject(err);
        }
      })();
    });

    proc.on("error", reject);
  });
}

async function findFile(dir: string, fileName: string): Promise<string | null> {
  const entries = await fs.readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      const found = await findFile(fullPath, fileName);
      if (found) return found;
    } else if (entry.name === fileName) {
      return fullPath;
    }
  }

  return null;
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
  await fs.access(FFMPEG_PATH);
  const bounded = AbortSignal.any([
    ...(signal ? [signal] : []),
    AbortSignal.timeout(10 * 60 * 1000),
  ]);
  bounded.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      FFMPEG_PATH,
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

function buildSubtitleMuxArgs(subtitles: StagedSubtitleTrack[], firstInputIndex: number): string[] {
  const inputArgs: string[] = [];
  const mapArgs: string[] = [];
  const metaArgs: string[] = [];
  for (let i = 0; i < subtitles.length; i++) {
    const sub = subtitles[i];
    const lang = normalizeLanguageIso639_2(sub.language) ?? "deu";
    inputArgs.push("-i", sub.path);
    mapArgs.push("-map", `${firstInputIndex + i}:0`);
    metaArgs.push(`-metadata:s:s:${i}`, `language=${lang}`);
    if (sub.label) {
      metaArgs.push(`-metadata:s:s:${i}`, `title=${sub.label}`);
    }
    const dispositions = [
      ...(sub.hearingImpaired ? ["hearing_impaired"] : []),
      ...(sub.forced ? ["forced"] : []),
    ];
    if (dispositions.length > 0) {
      metaArgs.push(`-disposition:s:${i}`, dispositions.join("+"));
    }
  }
  return [...inputArgs, ...mapArgs, ...metaArgs];
}

export async function convertMp4ToMkv(
  mp4Path: string,
  mkvPath: string,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal,
  subtitles: StagedSubtitleTrack[] = []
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
    const subInputs = subtitles.flatMap((sub) => ["-i", sub.path]);
    const subMaps = subtitles.flatMap((_, idx) => ["-map", `${idx + 1}:0`]);
    const subMeta = buildSubtitleMuxArgs(subtitles, 1).slice(subInputs.length + subMaps.length);
    // Stream copy preserves any source track metadata without inventing language;
    // optional staged SRT subtitles are muxed losslessly in the same pass.
    const args = [
      "-nostdin",
      "-i",
      mp4Path,
      ...subInputs,
      "-map",
      "0:v",
      "-map",
      "0:a",
      ...subMaps,
      ...(subtitles.length > 0 ? ["-c:v", "copy", "-c:a", "copy", "-c:s", "srt"] : ["-c", "copy"]),
      ...subMeta,
      "-n", // Never overwrite another output, even on a stale-owner race.
      mkvPath,
    ];

    console.log(`[FFmpeg] Starting conversion: ${mp4Path} -> ${mkvPath}`);
    const proc = spawn(FFMPEG_PATH, args, {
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
          console.log(`[FFmpeg] Conversion completed: ${mkvPath}`);

          // Delete original MP4 file
          try {
            await fs.unlink(mp4Path);
            console.log(`[FFmpeg] Deleted original file: ${mp4Path}`);
          } catch {
            console.warn("[FFmpeg] Could not delete original file");
          }

          resolve({ success: true, outputPath: mkvPath });
        } else {
          console.error(`[FFmpeg] Conversion failed with code ${code}`);
          resolve({ success: false, error: `FFmpeg exited with code ${code}` });
        }
      })();
    });

    proc.on("error", () => {
      console.error("[FFmpeg] Process error");
      resolve({ success: false, error: "FFmpeg process failed" });
    });
  });
}

/** Losslessly mux staged SRT subtitle tracks into an existing MKV container. */
export async function muxSubtitlesIntoMkv(
  inputMkvPath: string,
  outputMkvPath: string,
  subtitles: StagedSubtitleTrack[],
  signal?: AbortSignal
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
    const subInputs = subtitles.flatMap((sub) => ["-i", sub.path]);
    const subMaps = subtitles.flatMap((_, idx) => ["-map", `${idx + 1}:0`]);
    const subMeta = buildSubtitleMuxArgs(subtitles, 1).slice(subInputs.length + subMaps.length);
    const args = [
      "-nostdin",
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-i",
      inputMkvPath,
      ...subInputs,
      "-map",
      "0:v",
      "-map",
      "0:a",
      "-map",
      "0:s?",
      ...subMaps,
      "-c:v",
      "copy",
      "-c:a",
      "copy",
      "-c:s",
      "srt",
      ...subMeta,
      "-n",
      outputMkvPath,
    ];
    const proc = spawn(FFMPEG_PATH, args, {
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

export interface SecondaryAudioInput {
  path: string;
  language: string;
  title?: string;
}

/**
 * Mux a separately-downloaded video-only file and audio-only file (plus optional verified
 * original-language secondary audio track) into one output.
 * The output container is determined by outputPath's extension.
 */
export async function mergeVideoAudio(
  videoPath: string,
  audioPath: string,
  outputPath: string,
  signal?: AbortSignal,
  allowInstall = true,
  selectedAudioLanguage?: "de",
  secondaryAudio?: SecondaryAudioInput
): Promise<ConversionResult> {
  const ffmpegExists = allowInstall
    ? await ensureFfmpegExists()
    : await fs.access(FFMPEG_PATH).then(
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
    const secondaryLang = secondaryAudio
      ? (normalizeLanguageIso639_2(secondaryAudio.language) ?? secondaryAudio.language)
      : undefined;
    // Only a provider-selected German playlist may supply a language label.
    // When dual-audio is active, tag 0:a:0 as default German and 0:a:1 as non-default original.
    const args = [
      "-nostdin",
      "-i",
      videoPath,
      "-i",
      audioPath,
      ...(secondaryAudio ? ["-i", secondaryAudio.path] : []),
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      ...(secondaryAudio ? ["-map", "2:a:0"] : []),
      "-c",
      "copy",
      ...(selectedAudioLanguage === "de" ? ["-metadata:s:a:0", "language=deu"] : []),
      ...(secondaryAudio
        ? [
            "-disposition:a:0",
            "default",
            "-metadata:s:a:0",
            "title=Deutsch",
            "-metadata:s:a:1",
            `language=${secondaryLang}`,
            "-disposition:a:1",
            "0",
            "-metadata:s:a:1",
            `title=${secondaryAudio.title?.trim() || secondaryLang}`,
          ]
        : []),
      "-n",
      outputPath,
    ];

    console.log(`[FFmpeg] Muxing video+audio: ${videoPath} + ${audioPath} -> ${outputPath}`);
    const proc = spawn(FFMPEG_PATH, args, {
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    bindOwnedProcessAbort(proc, signal);

    proc.stderr.on("data", () => {});

    proc.on("close", (code) => {
      if (code === 0 && !signal?.aborted) {
        console.log(`[FFmpeg] Mux completed: ${outputPath}`);
        resolve({ success: true, outputPath });
      } else {
        console.error(`[FFmpeg] Mux failed with code ${code}`);
        resolve({ success: false, error: `FFmpeg exited with code ${code}` });
      }
    });

    proc.on("error", () => {
      console.error("[FFmpeg] Process error");
      resolve({ success: false, error: "FFmpeg process failed" });
    });
  });
}
