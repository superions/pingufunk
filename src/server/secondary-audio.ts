import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isLoopbackTestHttpUrl, isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { stableUrlIdentity } from "@/lib/language-editions";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_2 } from "@/lib/languages";
import { describeError, logger } from "@/lib/logger";
import { resolveStreamingProxyUrl } from "@/lib/proxy-routing";
import { isOriginalAudioEnabled } from "@/lib/settings";
import { getStoredEnrichment } from "@/sources/enrichment-store";
import type { MkvContainerMetadata } from "@/types/provider";
import { paceDownloadBytes } from "@/lib/bandwidth-pacer";
import { downloadFile } from "@/transports/download-transfer";
import type { ConversionResult } from "@/transports/ffmpeg";
import type { SecondaryAudioInput } from "@/transports/ffmpeg-args";
import type { StagedSubtitleTrack } from "@/types/provider";

/** Hard wall-clock cap for optional secondary OV-MP4 download; stalls still abort in 60s inside `downloadFile`. */
const SECONDARY_MP4_MAX_DURATION_MS = 4 * 60 * 60 * 1000;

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
  try {
    const proxyUrl = await resolveStreamingProxyUrl(undefined, candidate.url);
    const failure = await downloadFile(candidate.url, tempPath, undefined, signal, {
      pace: paceDownloadBytes,
      maxDurationMs: SECONDARY_MP4_MAX_DURATION_MS,
      ...(proxyUrl ? { proxyUrl } : {}),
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
 * subtitles, and container metadata, falling back gracefully on optional track failures
 * while guaranteeing cleanup of any staged OV-MP4 file.
 */
export async function convertMp4ToMkvWithOptionalDualAudio(options: {
  downloadId: string;
  downloadUrl: string;
  stagingDir: string;
  filename: string;
  stagedPath: string;
  convertedPath: string;
  subtitles: StagedSubtitleTrack[];
  mkvMetadata?: MkvContainerMetadata;
  primaryAudioLanguage?: string | null;
  signal: AbortSignal;
  isCancelled: () => boolean;
}): Promise<ConversionResult> {
  const { convertMp4ToMkv } = await import("@/transports/ffmpeg");
  const secondaryAudio = await stageSecondaryMp4Audio(
    options.downloadUrl,
    options.stagingDir,
    options.filename,
    options.signal
  );
  try {
    let conversion = await convertMp4ToMkv(
      options.stagedPath,
      options.convertedPath,
      undefined,
      options.signal,
      options.subtitles,
      options.mkvMetadata,
      secondaryAudio ?? undefined,
      options.primaryAudioLanguage
    );
    if (!conversion.success && secondaryAudio && !options.isCancelled()) {
      logger.warn("DualAudio", "MKV dual-audio mux failed; retrying single-track German MKV", {
        jobId: options.downloadId,
      });
      await fs.unlink(options.convertedPath).catch(() => {});
      conversion = await convertMp4ToMkv(
        options.stagedPath,
        options.convertedPath,
        undefined,
        options.signal,
        options.subtitles,
        options.mkvMetadata,
        undefined,
        options.primaryAudioLanguage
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
        undefined,
        options.signal,
        [],
        options.mkvMetadata,
        undefined,
        options.primaryAudioLanguage
      );
    }
    return conversion;
  } finally {
    await secondaryAudio?.cleanup();
  }
}
