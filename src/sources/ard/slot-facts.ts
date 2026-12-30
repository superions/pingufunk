import type { SourceAvailability } from "@/lib/content-dates";
import type { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import { isProbeableMp4, probeMp4MediaFacts, type Mp4MediaFacts } from "@/lib/mp4-audio-language";
import { mediaSourceIdentity } from "../enrichment-store";
import type { SourceAudioTrack, SourceSubtitleTrack } from "../types";
import { resolveArdHls, type ArdHlsResolution } from "./hls";
import {
  ardDimensions,
  ardSubtitleLanguageCodes,
  classifyArdAudio,
  isArdHlsMediaEntry,
  isArdHlsUrl,
  isArdOriginalVersion,
  isArdProgressiveMp4,
  matchArdMediaEntries,
  mergeArdAudioTracks,
  type ArdAudioClassification,
  type ArdEdition,
} from "./media";
import type { ArdMedia } from "./page-gateway";

async function tryInspectDeclaredHls(
  media: ArdMedia[],
  url: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<ArdHlsResolution | null> {
  if (!isArdHlsUrl(url)) return null;
  if (signal?.aborted || budget.remainingAttempts <= 0 || Date.now() >= budget.deadlineAt) {
    return null;
  }
  if (!matchArdMediaEntries(media, url).some((entry) => isArdHlsMediaEntry(entry))) return null;
  try {
    return await resolveArdHls(url, budget, signal);
  } catch (error) {
    logger.warn("ARD", "HLS master manifest inspection failed; keeping Page-Gateway facts", {
      ...describeError(error),
    });
    return null;
  }
}

/**
 * Bounded MP4 header fallback exclusively for matched progressive MP4s whose Page-Gateway
 * entry lacks audio declarations (`undeclared_mp4`) on an allowlisted `isProbeableMp4` host.
 * Conflicting, mixed-language, or sign-language entries never fall back to header probing.
 */
async function tryProbeUndeclaredMp4(
  classified: ArdAudioClassification,
  url: string,
  includeDimensions: boolean,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<Mp4MediaFacts | null> {
  if (classified.status !== "undeclared_mp4") return null;
  if (!isArdProgressiveMp4(url) || !isProbeableMp4(url)) return null;
  if (signal?.aborted || budget.remainingAttempts <= 0 || Date.now() >= budget.deadlineAt) {
    return null;
  }
  try {
    return await probeMp4MediaFacts(url, budget, includeDimensions, undefined, signal);
  } catch (error) {
    logger.warn("ARD", "MP4 header probe fallback failed; keeping Page-Gateway facts", {
      ...describeError(error),
    });
    return null;
  }
}

/**
 * Bind declared Page-Gateway availability to the verified matched Filmliste slot URL(s)
 * so rotated query tokens evaluate `rights_current` / `expired` accurately without exceeding
 * the 200-URL cap or exposing unmatched URLs.
 */
export function buildEffectiveArdAvailability(
  availability: SourceAvailability,
  matchedUrls: string[],
  singleSlotOnly = false
): SourceAvailability {
  if (availability.state !== "declared_rights" || matchedUrls.length === 0) return availability;
  const deduped = singleSlotOnly
    ? [...new Set(matchedUrls)]
    : [...new Set([...matchedUrls, ...availability.urls])].slice(0, 200);
  return { ...availability, urls: deduped };
}

function mergeArdFacts(
  classified: ArdAudioClassification,
  hlsFacts: ArdHlsResolution | null,
  mp4Facts: Mp4MediaFacts | null
) {
  const edition = classified.status === "declared" ? classified.edition : null;
  const hasDeclaredTrackKind = edition !== null || hlsFacts !== null;
  const audioLanguage =
    edition?.audioLanguage ?? hlsFacts?.language ?? mp4Facts?.audioLanguage ?? null;
  const hasDeclaredOriginalVersion =
    hasDeclaredTrackKind ||
    (classified.status === "undeclared_mp4" &&
      classified.originalLanguage !== null &&
      mp4Facts?.audioLanguage != null);
  const originalVersion =
    edition?.originalVersion ??
    hlsFacts?.originalVersion ??
    (classified.status === "undeclared_mp4" && mp4Facts?.audioLanguage
      ? isArdOriginalVersion(classified.originalLanguage, mp4Facts.audioLanguage)
      : false);
  const audioDescription = edition?.audioDescription ?? hlsFacts?.audioDescription ?? false;
  const signLanguage = hlsFacts?.signLanguage ?? false;
  const clearSpeech = edition?.clearSpeech ?? hlsFacts?.clearSpeech ?? false;
  const hasEditionInfo =
    edition !== null || audioLanguage !== null || audioDescription || signLanguage || clearSpeech;
  return {
    edition,
    hasDeclaredTrackKind,
    hasDeclaredOriginalVersion,
    audioLanguage,
    originalVersion,
    audioDescription,
    signLanguage,
    clearSpeech,
    hasEditionInfo,
  };
}

/**
 * Emit `ard_media` evidence only from an unambiguous ARD Page-Gateway declaration
 * (`edition?.audioLanguage === "de"`), never synthesized from MP4 header probing alone.
 */
function buildArdAudioEvidence(
  id: string,
  url: string,
  edition: ArdEdition | null,
  signLanguage: boolean
) {
  if (edition?.audioLanguage !== "de" || edition.audioDescription || signLanguage) return undefined;
  return {
    provider: "ard_media" as const,
    videoId: id,
    language: "de",
    mediaIdentity: mediaSourceIdentity(url),
  };
}

export async function resolveArdSlotFacts(
  id: string,
  media: ArdMedia[],
  url: string,
  subtitleTracks: SourceSubtitleTrack[],
  ovAudioTrack: SourceAudioTrack | null,
  budget: HttpRequestBudget,
  signal?: AbortSignal
) {
  const classified = classifyArdAudio(media, url);
  const declaredDim = ardDimensions(media, url);
  const hlsFacts = await tryInspectDeclaredHls(media, url, budget, signal);
  const mp4Facts = await tryProbeUndeclaredMp4(
    classified,
    url,
    declaredDim === null,
    budget,
    signal
  );
  const merged = mergeArdFacts(classified, hlsFacts, mp4Facts);
  const effectiveDim =
    declaredDim ??
    (hlsFacts?.width && hlsFacts?.height
      ? { width: hlsFacts.width, height: hlsFacts.height }
      : (mp4Facts?.videoDimensions ?? null));
  const subtitleLanguages = ardSubtitleLanguageCodes(
    subtitleTracks,
    hlsFacts?.subtitleLanguages ?? []
  );
  const audioEvidence = buildArdAudioEvidence(id, url, merged.edition, merged.signLanguage);
  // Only attach an OV MP4 dual-audio track when Page-Gateway or HLS explicitly proved track kind
  // (never on an undeclared MP4 probe whose title could still denote AD or Clear Speech).
  const audioTracks = mergeArdAudioTracks(
    hlsFacts?.audioTracks,
    merged.hasDeclaredTrackKind ? ovAudioTrack : null,
    url,
    merged
  );
  const mediaCodecs = hlsFacts?.mediaCodecs ?? mp4Facts?.mediaCodecs;
  return {
    classified,
    ...merged,
    effectiveDim,
    bandwidthBps: hlsFacts?.bandwidthBps,
    ...(mediaCodecs ? { mediaCodecs } : {}),
    subtitleLanguages,
    audioEvidence,
    audioTracks,
  };
}
