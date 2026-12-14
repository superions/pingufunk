import type { ApiResultItem } from "@/types";
import { mediaSourceIdentity, type StoredEnrichmentRow } from "./enrichment-store";
import type { SourceAudioTrack, SourceFacts, SourceSubtitleTrack } from "./types";

/** Fail-closed proof: true only when a hydrated YouTube item has verified selection & audio evidence. */
export function isVerifiedYoutubeHydration(item: ApiResultItem): boolean {
  return Boolean(
    item.sourceRef &&
    "selection" in item.sourceRef &&
    item.sourceAudioEvidence?.provider === "youtube" &&
    item.audioLanguage
  );
}

/**
 * Decide whether a cached `SourceEnrichment` row already settles background enrichment work:
 * - `unavailable` (negative cache): settled so workers never waste chunk slots re-probing.
 * - `ok`: settled for Mediathek items; for YouTube items only when `isVerifiedYoutubeHydration`
 *   passes so legacy/corrupt rows lacking a valid `selection` self-heal instead of looping.
 */
export function isStoredEnrichmentSettled(
  item: ApiResultItem,
  row: StoredEnrichmentRow | undefined,
  url: string
): boolean {
  if (!row) return false;
  if (row.status === "unavailable") return true;
  if (row.status !== "ok") return false;
  if (item.sourceProviderId === "youtube" || Boolean(item.sourceRef)) {
    return isVerifiedYoutubeHydration(applyStoredFacts(item, row, url));
  }
  return true;
}

export function applyStoredFacts(
  item: ApiResultItem,
  row: StoredEnrichmentRow,
  url: string
): ApiResultItem {
  const dimensions =
    row.width && row.height && url ? [{ url, width: row.width, height: row.height }] : undefined;
  let extra: {
    sourceRef?: ApiResultItem["sourceRef"];
    renditions?: ApiResultItem["sourceRenditions"];
    fingerprint?: string;
    duration?: number;
    bandwidthBps?: number;
    subtitleTracks?: SourceSubtitleTrack[];
    audioTracks?: SourceAudioTrack[];
  } | null = null;
  if (row.extraJson) {
    try {
      extra = JSON.parse(row.extraJson);
    } catch {
      extra = null;
    }
  }
  let subtitleLanguages: string[] | undefined;
  if (row.subtitleLanguagesJson) {
    try {
      const parsed = JSON.parse(row.subtitleLanguagesJson);
      if (Array.isArray(parsed)) {
        const clean = parsed.filter(
          (v): v is string => typeof v === "string" && v.trim().length > 0
        );
        if (clean.length > 0) subtitleLanguages = clean;
      }
    } catch {
      subtitleLanguages = undefined;
    }
  }
  const cachedRef =
    extra?.sourceRef && "selection" in extra.sourceRef ? extra.sourceRef : undefined;
  let ytRef:
    | (ApiResultItem["sourceRef"] & { selection: NonNullable<typeof cachedRef>["selection"] })
    | undefined;
  let ytRenditions: ApiResultItem["sourceRenditions"] | undefined;
  let ytFingerprint: string | undefined;
  if (cachedRef) {
    if (
      item.sourceRef &&
      (cachedRef.videoId !== item.sourceRef.videoId ||
        cachedRef.channelId !== item.sourceRef.channelId)
    ) {
      // Fail closed: never leak scalar audio/subtitle/dimension facts from a mismatched channel/video row.
      return item;
    }
    // Preserve the current bound YoutubeSourceIdentity (mappingRevision, programme, playlistId)
    // while reusing the cached selection so playlist refreshes never fail validateYoutubeEnqueue.
    const baseIdentity = item.sourceRef
      ? (() => {
          const { selection: _ignored, ...identity } = item.sourceRef as typeof cachedRef;
          return identity;
        })()
      : (() => {
          const { selection: _ignored, ...identity } = cachedRef;
          return identity;
        })();
    ytRef = { ...baseIdentity, selection: cachedRef.selection };
    try {
      ytFingerprint = mediaSourceIdentity(item.url_website, ytRef);
    } catch {
      // Malformed or legacy cached selection: discard cache row cleanly so caller can re-probe.
      return item;
    }
    if (Array.isArray(extra?.renditions)) {
      const rebound = extra.renditions
        .filter(
          (r) =>
            r &&
            "selection" in r &&
            r.videoId === ytRef!.videoId &&
            r.channelId === ytRef!.channelId
        )
        .map((r) => ({ ...baseIdentity, selection: r.selection }));
      if (rebound.length > 0) ytRenditions = rebound;
    }
  }
  return {
    ...item,
    ...(row.audioLanguage ? { audioLanguage: row.audioLanguage } : {}),
    ...(subtitleLanguages
      ? {
          subtitleLanguages,
          ...(item.subtitleLanguage ? {} : { subtitleLanguage: subtitleLanguages[0] }),
        }
      : {}),
    ...(typeof extra?.bandwidthBps === "number" && extra.bandwidthBps > 0
      ? { bandwidthBps: extra.bandwidthBps }
      : {}),
    ...(Array.isArray(extra?.subtitleTracks) && extra.subtitleTracks.length > 0
      ? { sourceSubtitleTracks: extra.subtitleTracks }
      : {}),
    ...(Array.isArray(extra?.audioTracks) && extra.audioTracks.length > 0
      ? { sourceAudioTracks: extra.audioTracks }
      : {}),
    ...(row.originalVersion ? { originalVersion: true } : {}),
    ...(row.audioDescription ? { audioDescription: true } : {}),
    ...(row.signLanguage ? { signLanguage: true } : {}),
    ...(row.clearSpeech ? { clearSpeech: true } : {}),
    ...(dimensions && !item.sourceVideoDimensions?.length
      ? { sourceVideoDimensions: dimensions }
      : {}),
    ...(ytRef
      ? {
          sourceRef: ytRef,
          ...(ytRenditions ? { sourceRenditions: ytRenditions } : {}),
          ...(extra?.duration ? { duration: extra.duration } : {}),
          ...(ytFingerprint ? { sourceAssetFingerprint: ytFingerprint } : {}),
          sourceAudioEvidence: {
            provider: "youtube" as const,
            videoId: ytRef.videoId,
            channelId: ytRef.channelId,
            language: ytRef.selection.language,
            mediaIdentity: ytFingerprint!,
            selection: ytRef.selection,
          },
        }
      : {}),
  };
}

export function applyLiveFacts(item: ApiResultItem, facts: SourceFacts): ApiResultItem {
  let extra: {
    sourceRef?: ApiResultItem["sourceRef"];
    renditions?: ApiResultItem["sourceRenditions"];
    fingerprint?: string;
    duration?: number;
    bandwidthBps?: number;
    subtitleTracks?: SourceSubtitleTrack[];
    audioTracks?: SourceAudioTrack[];
  } | null = null;
  if (facts.extraJson) {
    try {
      extra = JSON.parse(facts.extraJson);
    } catch {
      extra = null;
    }
  }
  const subtitleTracks = facts.subtitleTracks?.length
    ? facts.subtitleTracks
    : Array.isArray(extra?.subtitleTracks) && extra.subtitleTracks.length > 0
      ? extra.subtitleTracks
      : undefined;
  const audioTracks = facts.audioTracks?.length
    ? facts.audioTracks
    : Array.isArray(extra?.audioTracks) && extra.audioTracks.length > 0
      ? extra.audioTracks
      : undefined;
  return {
    ...item,
    ...(facts.audioLanguage !== null ? { audioLanguage: facts.audioLanguage } : {}),
    ...(facts.subtitleLanguage ? { subtitleLanguage: facts.subtitleLanguage } : {}),
    ...(facts.subtitleLanguages?.length ? { subtitleLanguages: facts.subtitleLanguages } : {}),
    ...(subtitleTracks ? { sourceSubtitleTracks: subtitleTracks } : {}),
    ...(audioTracks ? { sourceAudioTracks: audioTracks } : {}),
    ...(typeof extra?.bandwidthBps === "number" && extra.bandwidthBps > 0
      ? { bandwidthBps: extra.bandwidthBps }
      : {}),
    ...(facts.originalVersion !== undefined ? { originalVersion: facts.originalVersion } : {}),
    ...(facts.audioDescription ? { audioDescription: true } : {}),
    ...(facts.signLanguage ? { signLanguage: true } : {}),
    ...(facts.clearSpeech ? { clearSpeech: true } : {}),
    ...(facts.videoDimensions?.length ? { sourceVideoDimensions: facts.videoDimensions } : {}),
    ...(facts.sourceAvailability ? { sourceAvailability: facts.sourceAvailability } : {}),
    ...(facts.sourceAudioEvidence ? { sourceAudioEvidence: facts.sourceAudioEvidence } : {}),
    ...(facts.arteVerifiedVideoId ? { arteVerifiedVideoId: facts.arteVerifiedVideoId } : {}),
    ...(extra?.sourceRef ? { sourceRef: extra.sourceRef } : {}),
    ...(extra?.renditions ? { sourceRenditions: extra.renditions } : {}),
    ...(extra?.duration ? { duration: extra.duration } : {}),
    ...(extra?.fingerprint ? { sourceAssetFingerprint: extra.fingerprint } : {}),
  };
}
