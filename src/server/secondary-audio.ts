import * as fs from "node:fs/promises";
import * as path from "node:path";
import { inferMediaProxyScope } from "@/lib/http-transport";
import { isLoopbackTestHttpUrl, isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { stableUrlIdentity } from "@/lib/language-editions";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_2 } from "@/lib/languages";
import { describeError, logger } from "@/lib/logger";
import { isOriginalAudioEnabled } from "@/lib/settings";
import { getStoredEnrichment } from "@/sources/enrichment-store";
import type { MkvContainerMetadata, StagedSubtitleTrack } from "@/types/provider";
import { getActiveSpeedLimitBytesPerSec, paceDownloadBytes } from "@/lib/bandwidth-pacer";
import { downloadFile } from "@/transports/download-transfer";
import type { ConversionResult } from "@/transports/ffmpeg";
import type { SecondaryAudioInput } from "@/transports/ffmpeg-args";

const MIN_SECONDARY_MP4_TIMEOUT_MS = 120_000;
const MAX_SECONDARY_MP4_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** Conservative throughput floor (512 KiB/s) when unlimited so large OV MP4s on slow DSL do not time out at 120s. */
const UNLIMITED_FALLBACK_BYTES_PER_SEC = 512 * 1024;
/** Safety factor covering shared-slot contention and protocol overhead under active bandwidth limits. */
const BANDWIDTH_TIMEOUT_SAFETY_FACTOR = 2.5;

/**
 * Calculate a bounded timeout for downloading an optional secondary OV-MP4 track based on
 * expected file size and active bandwidth limit (minimum 2 min, maximum 2 h).
 */
export function computeSecondaryAudioTimeoutMs(
  expectedBytes: number,
  activeSpeedLimitBytesPerSec: number
): number {
  if (!Number.isFinite(expectedBytes) || expectedBytes <= 0) {
    return MIN_SECONDARY_MP4_TIMEOUT_MS;
  }
  const effectiveRate =
    Number.isFinite(activeSpeedLimitBytesPerSec) && activeSpeedLimitBytesPerSec > 0
      ? activeSpeedLimitBytesPerSec
      : UNLIMITED_FALLBACK_BYTES_PER_SEC;
  const factor = activeSpeedLimitBytesPerSec > 0 ? BANDWIDTH_TIMEOUT_SAFETY_FACTOR : 1;
  const estimatedMs = Math.ceil((expectedBytes / effectiveRate) * 1000 * factor);
  if (!Number.isFinite(estimatedMs)) return MAX_SECONDARY_MP4_TIMEOUT_MS;
  return Math.min(
    MAX_SECONDARY_MP4_TIMEOUT_MS,
    Math.max(MIN_SECONDARY_MP4_TIMEOUT_MS, estimatedMs)
  );
}

interface StagedSecondaryAudio extends SecondaryAudioInput {
  cleanup: () => Promise<void>;
}

function isSafeSecondaryMp4Url(raw: string, mainDownloadUrl: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    const loopbackTest = isLoopbackTestHttpUrl(url);
    if (url.protocol !== "https:" && !loopbackTest) return false;
    if (!loopbackTest && isPrivateOrLoopbackHostname(url.hostname)) return false;
    if (url.username || url.password || url.hash) return false;
    if (!/\.mp4$/i.test(url.pathname)) return false;
    return stableUrlIdentity(raw) !== stableUrlIdentity(mainDownloadUrl);
  } catch {
    return false;
  }
}

interface SecondaryMp4Candidate {
  url: string;
  language: string;
  title?: string;
}

function parseOriginalMp4Track(
  extraJson: string | null,
  mainDownloadUrl: string
): SecondaryMp4Candidate | null {
  if (!extraJson) return null;
  try {
    const parsed = JSON.parse(extraJson) as { audioTracks?: unknown };
    if (!Array.isArray(parsed.audioTracks)) return null;
    for (const entry of parsed.audioTracks) {
      if (!entry || typeof entry !== "object") continue;
      const track = entry as Record<string, unknown>;
      if (track.kind !== "original") continue;
      if (typeof track.language !== "string" || isGermanLanguageCode(track.language)) continue;
      const iso2 = normalizeLanguageIso639_2(track.language);
      if (!iso2 || iso2 === "deu") continue;
      if (typeof track.url !== "string" || !isSafeSecondaryMp4Url(track.url, mainDownloadUrl)) {
        continue;
      }
      return {
        url: track.url,
        language: track.language,
        title:
          typeof track.label === "string" && track.label.trim()
            ? track.label.trim()
            : `Originalton (${track.language.toUpperCase()})`,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Optionally download a verified smallest OV-MP4 rendition from `SourceEnrichment.extraJson.audioTracks`
 * for single-pass ARD dual-audio MKV muxing. Fails open (returns `null`) so optional OV errors never fail the video.
 */
async function stageSecondaryMp4Audio(
  downloadUrl: string,
  stagingDir: string,
  filename: string,
  stagedPrimaryBytes: number,
  signal?: AbortSignal
): Promise<StagedSecondaryAudio | null> {
  if (signal?.aborted) return null;
  if (!(await isOriginalAudioEnabled())) return null;

  const stored = await getStoredEnrichment(downloadUrl);
  const candidate = parseOriginalMp4Track(stored?.extraJson ?? null, downloadUrl);
  if (!candidate) return null;

  const tempPath = path.join(stagingDir, `.${filename}.ov-audio.mp4`);
  const cleanup = async () => {
    await fs.unlink(tempPath).catch(() => {});
  };
  const activeLimitBytesPerSec = await getActiveSpeedLimitBytesPerSec().catch(() => 0);
  const timeoutMs = computeSecondaryAudioTimeoutMs(stagedPrimaryBytes, activeLimitBytesPerSec);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  try {
    const proxyScope = inferMediaProxyScope(downloadUrl) ?? inferMediaProxyScope(candidate.url);
    const failure = await downloadFile(candidate.url, tempPath, undefined, combinedSignal, {
      pace: paceDownloadBytes,
      proxyScope,
    });
    if (failure) {
      await cleanup();
      if (!signal?.aborted) {
        logger.warn(
          "DualAudio",
          "Optional OV-MP4 audio download failed; falling back to German MKV",
          {
            reason: failure.reason,
            httpStatus: failure.httpStatus,
          }
        );
      }
      return null;
    }
    return {
      path: tempPath,
      language: candidate.language,
      title: candidate.title,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    if (!signal?.aborted) {
      logger.warn("DualAudio", "Optional OV-MP4 audio staging failed; falling back to German MKV", {
        ...describeError(error),
      });
    }
    return null;
  }
}

/**
 * Convert an MP4 to MKV in one lossless pass with optional staged OV-MP4 dual-audio,
 * subtitles, live FFmpeg progress, and container metadata, falling back gracefully on optional
 * track failures while guaranteeing cleanup of any staged OV-MP4 file.
 */
export async function convertMp4ToMkvWithOptionalDualAudio(options: {
  downloadId: string;
  downloadUrl: string;
  stagingDir: string;
  filename: string;
  stagedPath: string;
  stagedPrimaryBytes?: number;
  convertedPath: string;
  subtitles: StagedSubtitleTrack[];
  mkvMetadata?: MkvContainerMetadata;
  onProgress?: (percent: number) => void;
  signal: AbortSignal;
  isCancelled: () => boolean;
}): Promise<ConversionResult> {
  const { convertMp4ToMkv } = await import("@/transports/ffmpeg");
  const secondaryAudio = await stageSecondaryMp4Audio(
    options.downloadUrl,
    options.stagingDir,
    options.filename,
    options.stagedPrimaryBytes ?? 0,
    options.signal
  );
  try {
    let conversion = await convertMp4ToMkv(
      options.stagedPath,
      options.convertedPath,
      options.onProgress,
      options.signal,
      options.subtitles,
      options.mkvMetadata,
      secondaryAudio ?? undefined
    );
    if (!conversion.success && secondaryAudio && !options.isCancelled()) {
      logger.warn("DualAudio", "MKV dual-audio mux failed; retrying single-track German MKV", {
        jobId: options.downloadId,
      });
      await fs.unlink(options.convertedPath).catch(() => {});
      conversion = await convertMp4ToMkv(
        options.stagedPath,
        options.convertedPath,
        options.onProgress,
        options.signal,
        options.subtitles,
        options.mkvMetadata
      );
    }
    if (!conversion.success && options.subtitles.length > 0 && !options.isCancelled()) {
      logger.warn(
        "Subtitles",
        "MKV subtitle mux failed; retrying MKV conversion without subtitles",
        {
          jobId: options.downloadId,
        }
      );
      await fs.unlink(options.convertedPath).catch(() => {});
      conversion = await convertMp4ToMkv(
        options.stagedPath,
        options.convertedPath,
        options.onProgress,
        options.signal,
        [],
        options.mkvMetadata
      );
    }
    return conversion;
  } finally {
    await secondaryAudio?.cleanup();
  }
}
