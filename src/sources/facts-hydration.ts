import type { ApiResultItem } from "@/types";
import { mediaSourceIdentity, type StoredEnrichmentRow } from "./enrichment-store";
import type { SourceAudioTrack, SourceFacts, SourceSubtitleTrack } from "./types";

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
  const ytRef = extra?.sourceRef && "selection" in extra.sourceRef ? extra.sourceRef : undefined;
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
          ...(extra?.renditions ? { sourceRenditions: extra.renditions } : {}),
          ...(extra?.duration ? { duration: extra.duration } : {}),
          ...(extra?.fingerprint ? { sourceAssetFingerprint: extra.fingerprint } : {}),
          sourceAudioEvidence: {
            provider: "youtube" as const,
            videoId: ytRef.videoId,
            channelId: ytRef.channelId,
            language: ytRef.selection.language,
            mediaIdentity: extra?.fingerprint ?? mediaSourceIdentity(item.url_website, ytRef),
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
