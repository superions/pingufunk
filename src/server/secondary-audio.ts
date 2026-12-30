import * as fs from "node:fs/promises";
import * as path from "node:path";
import { inferMediaProxyScope } from "@/lib/http-transport";
import { isLoopbackTestHttpUrl, isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { stableUrlIdentity } from "@/lib/language-editions";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_2 } from "@/lib/languages";
import { describeError, logger } from "@/lib/logger";
import { productSettingsContext } from "@/lib/product-settings-context";
import { getSetting, isOriginalAudioEnabled } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { getStoredEnrichment } from "@/sources/enrichment-store";
import type { MkvContainerMetadata, StagedSubtitleTrack } from "@/types/provider";
import type { SourceAudioKind } from "@/types/source-media";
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
const MAX_ADDITIONAL_MP4_TRACKS = 4;

/**
 * Calculate a bounded timeout for downloading an optional secondary/additional MP4 track based on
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

interface StagedAdditionalAudio extends SecondaryAudioInput {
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

interface AdditionalMp4Candidate {
  url: string;
  language: string;
  title?: string;
  kind: SourceAudioKind;
}

function parseAdditionalMp4Tracks(
  extraJson: string | null,
  mainDownloadUrl: string,
  options: { includeOriginal: boolean; includeAdditional: boolean }
): AdditionalMp4Candidate[] {
  if (!extraJson) return [];
  try {
    const parsed = JSON.parse(extraJson) as { audioTracks?: unknown };
    if (!Array.isArray(parsed.audioTracks)) return [];
    const results: AdditionalMp4Candidate[] = [];
    const seenUrls = new Set<string>([stableUrlIdentity(mainDownloadUrl)]);
    let originalAdded = false;

    for (const entry of parsed.audioTracks) {
      if (results.length >= MAX_ADDITIONAL_MP4_TRACKS) break;
      if (!entry || typeof entry !== "object") continue;
      const track = entry as Record<string, unknown>;
      const kind = track.kind;
      if (typeof track.language !== "string") continue;
      const iso2 = normalizeLanguageIso639_2(track.language);
      if (!iso2 || iso2 === "und" || iso2 === "mul" || iso2 === "zxx") continue;
      if (typeof track.url !== "string" || !isSafeSecondaryMp4Url(track.url, mainDownloadUrl)) {
        continue;
      }
      const identity = stableUrlIdentity(track.url);
      if (seenUrls.has(identity)) continue;

      if (kind === "original") {
        if (!options.includeOriginal && !options.includeAdditional) continue;
        if (!options.includeAdditional && (originalAdded || isGermanLanguageCode(track.language))) {
          continue;
        }
        originalAdded = true;
        seenUrls.add(identity);
        results.push({
          url: track.url,
          language: track.language,
          kind: "original",
          title:
            typeof track.label === "string" && track.label.trim()
              ? track.label.trim()
              : `Originalton (${track.language.toUpperCase()})`,
        });
      } else if (
        options.includeAdditional &&
        (kind === "audio-description" || kind === "clear-speech")
      ) {
        seenUrls.add(identity);
        results.push({
          url: track.url,
          language: track.language,
          kind,
          title:
            typeof track.label === "string" && track.label.trim()
              ? track.label.trim()
              : kind === "audio-description"
                ? `Audiodeskription (${track.language.toUpperCase()})`
                : `Klare Sprache (${track.language.toUpperCase()})`,
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

async function isAdditionalAudioTracksEnabled(): Promise<boolean> {
  try {
    return (
      (await productSettingsContext.exit(() =>
        getSetting("download.includeAdditionalAudioTracks").then((raw) =>
          configuredSetting("download.includeAdditionalAudioTracks", raw)
        )
      )) === "true"
    );
  } catch {
    return false;
  }
}

/**
 * Optionally download verified secondary/additional MP4 renditions from `SourceEnrichment.extraJson.audioTracks`
 * (ARD, ZDF, ARTE, SRF, ORF) for single-pass multi-track MKV muxing. Fails open per track.
 */
async function stageAdditionalMp4AudioTracks(
  downloadUrl: string,
  stagingDir: string,
  filename: string,
  stagedPrimaryBytes: number,
  signal?: AbortSignal
): Promise<StagedAdditionalAudio[]> {
  if (signal?.aborted) return [];
  const [includeOriginal, includeAdditional] = await Promise.all([
    isOriginalAudioEnabled(),
    isAdditionalAudioTracksEnabled(),
  ]);
  if (!includeOriginal && !includeAdditional) return [];

  const stored = await getStoredEnrichment(downloadUrl);
  const candidates = parseAdditionalMp4Tracks(stored?.extraJson ?? null, downloadUrl, {
    includeOriginal,
    includeAdditional,
  });
  if (candidates.length === 0) return [];

  const activeLimitBytesPerSec = await getActiveSpeedLimitBytesPerSec().catch(() => 0);
  const timeoutMs = computeSecondaryAudioTimeoutMs(stagedPrimaryBytes, activeLimitBytesPerSec);
  const staged: StagedAdditionalAudio[] = [];

  for (let i = 0; i < candidates.length; i++) {
    if (signal?.aborted) break;
    const candidate = candidates[i];
    const tempPath = path.join(stagingDir, `.${filename}.extra-audio-${i}.mp4`);
    const cleanup = async () => {
      await fs.unlink(tempPath).catch(() => {});
    };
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
            "Optional additional MP4 audio download failed; continuing without extra track",
            {
              kind: candidate.kind,
              language: candidate.language,
              reason: failure.reason,
              httpStatus: failure.httpStatus,
            }
          );
        }
        continue;
      }
      staged.push({
        path: tempPath,
        language: candidate.language,
        title: candidate.title,
        kind: candidate.kind,
        cleanup,
      });
    } catch (error) {
      await cleanup();
      if (!signal?.aborted) {
        logger.warn(
          "DualAudio",
          "Optional additional MP4 audio staging failed; continuing without extra track",
          {
            kind: candidate.kind,
            language: candidate.language,
            ...describeError(error),
          }
        );
      }
    }
  }
  return staged;
}

/**
 * Convert an MP4 to MKV in one single lossless FFmpeg pass with primary audio language tagging,
 * optional verified additional audio tracks (original, AD with `visual_impaired`, clear-speech),
 * staged subtitles, live progress, and container metadata, falling back gracefully on optional failures.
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
  primaryAudioLanguage?: string;
  onProgress?: (percent: number) => void;
  signal: AbortSignal;
  isCancelled: () => boolean;
}): Promise<ConversionResult> {
  const { convertMp4ToMkv } = await import("@/transports/ffmpeg");
  const additionalTracks = await stageAdditionalMp4AudioTracks(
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
      additionalTracks.length > 0 ? additionalTracks : undefined,
      options.primaryAudioLanguage
    );
    if (!conversion.success && additionalTracks.length > 0 && !options.isCancelled()) {
      logger.warn("DualAudio", "MKV multi-track audio mux failed; retrying single-track MKV", {
        jobId: options.downloadId,
      });
      await fs.unlink(options.convertedPath).catch(() => {});
      conversion = await convertMp4ToMkv(
        options.stagedPath,
        options.convertedPath,
        options.onProgress,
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
        options.onProgress,
        options.signal,
        [],
        options.mkvMetadata,
        undefined,
        options.primaryAudioLanguage
      );
    }
    return conversion;
  } finally {
    await Promise.all(additionalTracks.map((track) => track.cleanup()));
  }
}
