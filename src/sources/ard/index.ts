import type { SourceAvailability } from "@/lib/content-dates";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import { isProbeableMp4, probeMp4MediaFacts, type Mp4MediaFacts } from "@/lib/mp4-audio-language";
import { getStreamHeight } from "@/lib/stream-url";
import type { ApiResultItem } from "@/types";
import type {
  ResolvedStream,
  SourceAudioTrack,
  SourceEnrichmentContext,
  SourceFacts,
  SourceModule,
  SourceSubtitleTrack,
} from "../types";
import { getStoredEnrichment, mediaSourceIdentity } from "../enrichment-store";
import {
  ardDimensions,
  ardEdition,
  ardSubtitleLanguageCodes,
  classifyArdAudio,
  extractArdOriginalAudioTrack,
  fallbackArdCatalogueSubtitle,
  hasArdHlsHint,
  isArdHlsMediaEntry,
  isArdHlsUrl,
  isArdOriginalVersion,
  isArdProgressiveMp4,
  matchArdMediaEntries,
  mergeArdAudioTracks,
  mergeArdSubtitleTracks,
  type ArdAudioClassification,
  type ArdEdition,
} from "./media";
import { resolveArdHls, type ArdHlsResolution } from "./hls";
import { ardVideoId, getArdSource, type ArdMedia } from "./page-gateway";

export {
  ardEdition,
  isArdHlsMediaEntry,
  isArdHlsUrl,
  isArdProgressiveMp4,
  matchArdMediaEntries,
} from "./media";
export {
  ardVideoId,
  getArdMedia,
  getArdSource,
  type ArdMedia,
  type ArdSourceData,
} from "./page-gateway";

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
function buildEffectiveArdAvailability(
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

async function resolveArdSlotFacts(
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
  return {
    classified,
    ...merged,
    effectiveDim,
    bandwidthBps: hlsFacts?.bandwidthBps,
    subtitleLanguages,
    audioEvidence,
    audioTracks,
  };
}

export const ardSource: SourceModule = {
  id: "ard",
  name: "ARD Mediathek",
  description: "ARD-Verbund (Das Erste, BR, NDR, WDR, SWR, MDR, HR, RBB, SR, ONE)",
  supportsStreaming: true,
  matches(item: ApiResultItem): boolean {
    return ardVideoId(item.url_website) !== null;
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    const id = ardVideoId(item.url_website);
    if (!id) return null;
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
    const source = await getArdSource(id, budget, ctx.signal);
    if (!source) return null;
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    const primaryUrl =
      urls.find((url) => ardEdition(source.media, url) !== null) ??
      urls.find((url) => matchArdMediaEntries(source.media, url).length > 0) ??
      urls[0];
    if (!primaryUrl) return null;

    const subtitleTracks = mergeArdSubtitleTracks(
      source.subtitleTracks,
      fallbackArdCatalogueSubtitle(item)
    );
    const ovAudioTrack = extractArdOriginalAudioTrack(source.media);
    const slot = await resolveArdSlotFacts(
      id,
      source.media,
      primaryUrl,
      subtitleTracks,
      ovAudioTrack,
      budget,
      ctx.signal
    );

    const videoDimensions = urls
      .map((url) => {
        const dim = ardDimensions(source.media, url);
        return dim ? { url, ...dim } : null;
      })
      .filter((entry): entry is { url: string; width: number; height: number } => entry !== null);
    if (slot.effectiveDim && !videoDimensions.some((entry) => entry.url === primaryUrl)) {
      videoDimensions.push({ url: primaryUrl, ...slot.effectiveDim });
    }
    const primaryDim = videoDimensions.find((d) => d.url === primaryUrl) ?? videoDimensions[0];

    const matchedSlotUrls = urls.filter(
      (url) => matchArdMediaEntries(source.media, url).length > 0
    );
    const effectiveAvailability = buildEffectiveArdAvailability(
      source.availability,
      matchedSlotUrls
    );

    const extraPayload: Record<string, unknown> = {};
    if (slot.bandwidthBps && slot.bandwidthBps > 0) extraPayload.bandwidthBps = slot.bandwidthBps;
    if (subtitleTracks.length > 0) extraPayload.subtitleTracks = subtitleTracks;
    if (slot.audioTracks.length > 0) extraPayload.audioTracks = slot.audioTracks;

    return {
      sourceModule: "ard",
      audioLanguage: slot.audioLanguage,
      ...(slot.subtitleLanguages[0] ? { subtitleLanguage: slot.subtitleLanguages[0] } : {}),
      ...(slot.subtitleLanguages.length > 0 ? { subtitleLanguages: slot.subtitleLanguages } : {}),
      ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
      ...(slot.audioTracks.length > 0 ? { audioTracks: slot.audioTracks } : {}),
      originalVersion: slot.originalVersion,
      audioDescription: slot.audioDescription,
      signLanguage: slot.signLanguage,
      clearSpeech: slot.clearSpeech,
      width: primaryDim?.width ?? null,
      height: primaryDim?.height ?? null,
      videoDimensions,
      availableUntil: source.availableUntil,
      sourceAvailability: effectiveAvailability,
      ...(slot.audioEvidence ? { sourceAudioEvidence: slot.audioEvidence } : {}),
      ...(Object.keys(extraPayload).length > 0 ? { extraJson: JSON.stringify(extraPayload) } : {}),
      status: "ok",
    };
  },
  async enrichRenditions(
    item: ApiResultItem,
    ctx: SourceEnrichmentContext
  ): Promise<ApiResultItem[] | null> {
    const id = ardVideoId(item.url_website);
    if (!id) return null;
    const slots = ["url_video_hd", "url_video", "url_video_low"] as const;
    const isSupportedSlot = (url: string) => isArdProgressiveMp4(url) || isArdHlsUrl(url);
    if (!slots.some((slot) => item[slot] && isSupportedSlot(item[slot]))) return null;
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
    const source = await getArdSource(id, budget, ctx.signal);
    if (!source) return null;

    const subtitleTracks = mergeArdSubtitleTracks(
      source.subtitleTracks,
      fallbackArdCatalogueSubtitle(item)
    );
    const ovAudioTrack = extractArdOriginalAudioTrack(source.media);
    const output: ApiResultItem[] = [];
    const conflictFallbacks: ApiResultItem[] = [];
    for (const slot of slots) {
      const url = item[slot];
      if (!url || !isSupportedSlot(url)) continue;
      if (!matchArdMediaEntries(source.media, url).length) continue;

      const resolved = await resolveArdSlotFacts(
        id,
        source.media,
        url,
        subtitleTracks,
        ovAudioTrack,
        budget,
        ctx.signal
      );
      const slotBase: ApiResultItem = {
        ...item,
        url_video_hd: slot === "url_video_hd" ? url : "",
        url_video: slot === "url_video" ? url : "",
        url_video_low: slot === "url_video_low" ? url : "",
        sourceAvailability: buildEffectiveArdAvailability(source.availability, [url], true),
      };
      if (!resolved.hasEditionInfo && !resolved.effectiveDim && !resolved.bandwidthBps) {
        // Keep matched Page-Gateway conflicts fail-closed without falling through to generic MP4 probing.
        if (resolved.classified.status === "conflict") conflictFallbacks.push(slotBase);
        continue;
      }

      output.push({
        ...slotBase,
        ...(resolved.hasEditionInfo
          ? {
              ...(resolved.audioLanguage !== null ? { audioLanguage: resolved.audioLanguage } : {}),
              // Omit undeclared false track-kind flags so title-based AD/Clear-Speech/OV detection
              // in classifyLanguageEdition stays active (matching warm DB hydration).
              ...(resolved.hasDeclaredOriginalVersion || resolved.originalVersion
                ? { originalVersion: resolved.originalVersion }
                : {}),
              ...(resolved.hasDeclaredTrackKind || resolved.audioDescription
                ? { audioDescription: resolved.audioDescription }
                : {}),
              ...(resolved.signLanguage ? { signLanguage: true } : {}),
              ...(resolved.hasDeclaredTrackKind || resolved.clearSpeech
                ? { clearSpeech: resolved.clearSpeech }
                : {}),
              ...(resolved.audioEvidence ? { sourceAudioEvidence: resolved.audioEvidence } : {}),
            }
          : {}),
        ...(resolved.effectiveDim
          ? { sourceVideoDimensions: [{ url, ...resolved.effectiveDim }] }
          : {}),
        ...(resolved.bandwidthBps ? { bandwidthBps: resolved.bandwidthBps } : {}),
        ...(resolved.subtitleLanguages[0]
          ? { subtitleLanguage: resolved.subtitleLanguages[0] }
          : {}),
        ...(resolved.subtitleLanguages.length > 0
          ? { subtitleLanguages: resolved.subtitleLanguages }
          : {}),
        ...(subtitleTracks.length > 0 ? { sourceSubtitleTracks: subtitleTracks } : {}),
        ...(resolved.audioTracks.length > 0 ? { sourceAudioTracks: resolved.audioTracks } : {}),
      });
    }
    return output.length ? output : conflictFallbacks.length ? conflictFallbacks : null;
  },
  async resolveStream(url, ctx): Promise<ResolvedStream | null> {
    const hashHeight = getStreamHeight(url);
    const cleanUrl = hashHeight !== undefined ? url.split("#")[0] : url;
    if (!isArdHlsUrl(cleanUrl)) return null;
    const stored = await getStoredEnrichment(cleanUrl);
    if (stored && stored.sourceModule !== "ard") return null;
    if (!stored && !hasArdHlsHint(cleanUrl)) return null;
    const resolved = await resolveArdHls(
      cleanUrl,
      ctx.budget,
      ctx.signal,
      ctx.maxHeight ?? hashHeight
    );
    if (!resolved) return null;
    return {
      videoUrl: resolved.videoUrl,
      ...(resolved.audioUrl ? { audioUrl: resolved.audioUrl } : {}),
      ...(resolved.language ? { language: resolved.language } : {}),
      ...(resolved.width !== null ? { width: resolved.width } : {}),
      ...(resolved.height !== null ? { height: resolved.height } : {}),
      originalVersion: resolved.originalVersion,
      clearSpeech: resolved.clearSpeech,
      ...(resolved.secondaryAudio ? { secondaryAudio: resolved.secondaryAudio } : {}),
      ...(resolved.subtitleTracks.length > 0 ? { subtitleTracks: resolved.subtitleTracks } : {}),
    };
  },
  async isEnabled() {
    return true;
  },
  async getStatus() {
    return { enabled: true, healthy: true };
  },
};
