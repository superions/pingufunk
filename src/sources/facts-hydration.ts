import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import type { ApiResultItem } from "@/types";
import { ardVideoId } from "./ard/page-gateway";
import { mediaSourceIdentity, urlIdentityHash, type StoredEnrichmentRow } from "./enrichment-store";
import { isUnavailableEnrichmentStatus } from "./fsk-window";
import type {
  SourceAudioEvidence,
  SourceAudioTrack,
  SourceFacts,
  SourceMediaCodecs,
  SourceModuleId,
  SourceSubtitleTrack,
} from "./types";

const RENDITION_SLOTS = ["url_video_hd", "url_video", "url_video_low"] as const;

interface ParsedExtraJson {
  sourceRef?: ApiResultItem["sourceRef"];
  renditions?: ApiResultItem["sourceRenditions"];
  fingerprint?: string;
  duration?: number;
  bandwidthBps?: number;
  subtitleTracks?: SourceSubtitleTrack[];
  audioTracks?: SourceAudioTrack[];
  mediaCodecs?: SourceMediaCodecs;
  resolvedUrl?: string;
  sourceAudioEvidence?: unknown;
  fallbackFrom?: SourceModuleId;
}

function parseExtraJson(raw: string | null | undefined): ParsedExtraJson | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as ParsedExtraJson)
      : null;
  } catch {
    return null;
  }
}

/** Validate a cached/live rewritten HTTPS media URL (no private hosts, ports, credentials, or hashes). */
function isSafeResolvedHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !isPrivateOrLoopbackHostname(url.hostname) &&
      /\.(?:mp4|m3u8)$/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * Restore non-YouTube provider audio evidence from `SourceEnrichment.extraJson` strictly
 * fail-closed: requires a canonical provider, non-empty videoId/language, and exact
 * `mediaIdentity === mediaSourceIdentity(effectiveUrl)`.
 */
function parseStoredSourceAudioEvidence(
  raw: unknown,
  effectiveUrl: string
): SourceAudioEvidence | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !effectiveUrl) return undefined;
  const provider = Reflect.get(raw, "provider");
  const videoId = Reflect.get(raw, "videoId");
  const language = Reflect.get(raw, "language");
  const mediaIdentity = Reflect.get(raw, "mediaIdentity");
  if (
    (provider !== "ard_media" && provider !== "zdf_media" && provider !== "arte_hbbtv") ||
    typeof videoId !== "string" ||
    !videoId.trim() ||
    typeof language !== "string" ||
    !language.trim() ||
    typeof mediaIdentity !== "string" ||
    mediaIdentity !== mediaSourceIdentity(effectiveUrl)
  ) {
    return undefined;
  }
  return { provider, videoId, language, mediaIdentity };
}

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
 * Detect legacy pre-S1.2 generic fallback rows on canonical ARD items (`audioLanguage: null`
 * without `fallbackFrom: "ard"`) so they self-heal once via `ardSource` without looping.
 */
function isLegacyUnhealedArdGenericRow(
  item: ApiResultItem,
  row: StoredEnrichmentRow | undefined
): boolean {
  if (!row || row.status !== "ok") return false;
  if (row.sourceModule !== "generic" || row.audioLanguage !== null) return false;
  if (ardVideoId(item.url_website) === null) return false;
  const extra = parseExtraJson(row.extraJson);
  return extra?.fallbackFrom !== "ard";
}

/** Extract a validated HTTPS `resolvedUrl` alias from a cached `SourceEnrichment` row. */
export function readStoredResolvedUrl(row: StoredEnrichmentRow): string | null {
  const extra = parseExtraJson(row.extraJson);
  return isSafeResolvedHttpsUrl(extra?.resolvedUrl) ? extra.resolvedUrl : null;
}

/** True when a cached generic fallback row was explicitly recorded for `moduleId` (anti-loop). */
export function isSettledModuleGenericFallback(
  row: StoredEnrichmentRow | undefined,
  moduleId: SourceModuleId
): boolean {
  if (!row || row.status !== "ok" || row.sourceModule !== "generic") return false;
  return parseExtraJson(row.extraJson)?.fallbackFrom === moduleId;
}

/**
 * Decide whether a cached `SourceEnrichment` row already settles enrichment work:
 * - `unavailable` (negative cache): settled so workers never waste chunk slots re-probing.
 * - `ok`: settled for Mediathek items unless an ARD item holds a legacy unhealed `generic`
 *   row lacking `audioLanguage`; for YouTube items only when `isVerifiedYoutubeHydration` passes.
 */
export function isStoredEnrichmentSettled(
  item: ApiResultItem,
  row: StoredEnrichmentRow | undefined,
  url: string
): boolean {
  if (!row) return false;
  if (isUnavailableEnrichmentStatus(row.status)) return true;
  if (row.status !== "ok") return false;
  if (item.sourceProviderId === "youtube" || Boolean(item.sourceRef)) {
    return isVerifiedYoutubeHydration(applyStoredFacts(item, row, url));
  }
  if (isLegacyUnhealedArdGenericRow(item, row)) return false;
  return true;
}

function rewriteMatchingSlots(
  item: ApiResultItem,
  sourceUrl: string,
  resolvedUrl: string
): ApiResultItem {
  const sourceHash = sourceUrl ? urlIdentityHash(sourceUrl) : "";
  const next: ApiResultItem = { ...item };
  let replaced = false;
  for (const slot of RENDITION_SLOTS) {
    if (item[slot] && sourceHash && urlIdentityHash(item[slot]) === sourceHash) {
      next[slot] = resolvedUrl;
      replaced = true;
    }
  }
  if (!replaced) {
    const firstActive = RENDITION_SLOTS.find((slot) => Boolean(item[slot]));
    if (firstActive) next[firstActive] = resolvedUrl;
  }
  return next;
}

export function applyStoredFacts(
  item: ApiResultItem,
  row: StoredEnrichmentRow,
  url: string
): ApiResultItem {
  const extra = parseExtraJson(row.extraJson);
  const resolvedUrl =
    !item.sourceRef && isSafeResolvedHttpsUrl(extra?.resolvedUrl) ? extra.resolvedUrl : null;
  const effectiveUrl = resolvedUrl ?? url;
  const baseItem = resolvedUrl ? rewriteMatchingSlots(item, url, resolvedUrl) : item;
  const dimensions =
    row.width && row.height && effectiveUrl
      ? [{ url: effectiveUrl, width: row.width, height: row.height }]
      : undefined;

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
      baseItem.sourceRef &&
      (cachedRef.videoId !== baseItem.sourceRef.videoId ||
        cachedRef.channelId !== baseItem.sourceRef.channelId)
    ) {
      return baseItem;
    }
    const { selection: _ignored, ...baseIdentity } = (baseItem.sourceRef ??
      cachedRef) as typeof cachedRef;
    ytRef = { ...baseIdentity, selection: cachedRef.selection };
    try {
      ytFingerprint = mediaSourceIdentity(baseItem.url_website, ytRef);
    } catch {
      return baseItem;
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

  const restoredAudioEvidence = !ytRef
    ? parseStoredSourceAudioEvidence(extra?.sourceAudioEvidence, effectiveUrl)
    : undefined;

  return {
    ...baseItem,
    ...(row.audioLanguage ? { audioLanguage: row.audioLanguage } : {}),
    ...(subtitleLanguages
      ? {
          subtitleLanguages,
          ...(baseItem.subtitleLanguage ? {} : { subtitleLanguage: subtitleLanguages[0] }),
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
    ...(extra?.mediaCodecs ? { sourceMediaCodecs: extra.mediaCodecs } : {}),
    ...(row.originalVersion ? { originalVersion: true } : {}),
    ...(row.audioDescription ? { audioDescription: true } : {}),
    ...(row.signLanguage ? { signLanguage: true } : {}),
    ...(row.clearSpeech ? { clearSpeech: true } : {}),
    ...(dimensions && !baseItem.sourceVideoDimensions?.length
      ? { sourceVideoDimensions: dimensions }
      : {}),
    ...(restoredAudioEvidence ? { sourceAudioEvidence: restoredAudioEvidence } : {}),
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
  const extra = parseExtraJson(facts.extraJson);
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
  const resolvedUrl = isSafeResolvedHttpsUrl(facts.resolvedUrl) ? facts.resolvedUrl : null;
  let baseItem = item;
  if (resolvedUrl) {
    const firstActive = RENDITION_SLOTS.find((slot) => Boolean(item[slot])) ?? "url_video";
    baseItem = {
      ...item,
      url_video_hd: firstActive === "url_video_hd" ? resolvedUrl : "",
      url_video: firstActive === "url_video" ? resolvedUrl : "",
      url_video_low: firstActive === "url_video_low" ? resolvedUrl : "",
    };
  }
  return {
    ...baseItem,
    ...(facts.audioLanguage !== null ? { audioLanguage: facts.audioLanguage } : {}),
    ...(facts.subtitleLanguage ? { subtitleLanguage: facts.subtitleLanguage } : {}),
    ...(facts.subtitleLanguages?.length ? { subtitleLanguages: facts.subtitleLanguages } : {}),
    ...(subtitleTracks ? { sourceSubtitleTracks: subtitleTracks } : {}),
    ...(audioTracks ? { sourceAudioTracks: audioTracks } : {}),
    ...((facts.mediaCodecs ?? extra?.mediaCodecs)
      ? { sourceMediaCodecs: facts.mediaCodecs ?? extra?.mediaCodecs }
      : {}),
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
    ...(facts.verifiedProviderItemId
      ? { verifiedProviderItemId: facts.verifiedProviderItemId }
      : {}),
    ...(extra?.sourceRef ? { sourceRef: extra.sourceRef } : {}),
    ...(extra?.renditions ? { sourceRenditions: extra.renditions } : {}),
    ...(extra?.duration ? { duration: extra.duration } : {}),
    ...(extra?.fingerprint ? { sourceAssetFingerprint: extra.fingerprint } : {}),
  };
}
