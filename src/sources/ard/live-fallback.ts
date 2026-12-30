import type { SourceAvailability } from "@/lib/content-dates";
import { classifyLanguageEdition, stableUrlIdentity } from "@/lib/language-editions";
import { resolutionBucket, resolutionRank } from "@/lib/rendition-quality";
import type { ApiResultItem } from "@/types";
import type {
  SourceAudioEvidence,
  SourceAudioTrack,
  SourceMediaCodecs,
  SourceSubtitleTrack,
} from "../types";
import {
  ardDimensions,
  classifyArdAudio,
  isArdHlsMediaEntry,
  isArdHlsUrl,
  isArdProgressiveMp4,
  isArdSignLanguageUrl,
  isSafeArdHttpsUrl,
  type ArdMediaLike,
} from "./media";
import { ardVideoId, type ArdMedia } from "./page-gateway";

export type ArdSlotKey = "url_video_hd" | "url_video" | "url_video_low";

type CatalogueArdEdition =
  "standard" | "audio_description" | "clear_speech" | "sign_language" | "original_version";

export interface LiveArdCandidate {
  slot: ArdSlotKey;
  liveUrl: string;
  staleSlotUrl: string;
  catalogueEdition: CatalogueArdEdition;
  /** Which Page-Gateway stream pool matched (`sign-language` stream vs `main` stream). */
  fromSignLanguageStream?: boolean;
}

const ARD_SLOTS: readonly ArdSlotKey[] = ["url_video_hd", "url_video", "url_video_low"];

type MediaClass = "mp4" | "hls";

function urlMediaClass(url: string): MediaClass | null {
  if (isArdProgressiveMp4(url)) return "mp4";
  if (isArdHlsUrl(url)) return "hls";
  return null;
}

function entryMediaClass(entry: Pick<ArdMediaLike, "url" | "mimeType">): MediaClass | null {
  if (!isSafeArdHttpsUrl(entry.url)) return null;
  if (entry.mimeType === "video/mp4" && isArdProgressiveMp4(entry.url)) return "mp4";
  if (isArdHlsMediaEntry(entry) && isArdHlsUrl(entry.url)) return "hls";
  return null;
}

function urlOriginAndPath(raw: string): { origin: string; originPath: string } | null {
  if (!isSafeArdHttpsUrl(raw)) return null;
  try {
    const parsed = new URL(raw);
    return { origin: parsed.origin, originPath: `${parsed.origin}${parsed.pathname}` };
  } catch {
    return null;
  }
}

/**
 * Classify which ARD audio/accessibility edition a Filmliste row represents without
 * inferring language from broadcaster domains or channels.
 */
function classifyCatalogueArdEdition(item: ApiResultItem): CatalogueArdEdition {
  const edition = classifyLanguageEdition({ ...item, audioLanguage: undefined });
  const id = ardVideoId(item.url_website);
  const decodedId = id ? Buffer.from(id, "base64url").toString("utf8").toLowerCase() : "";

  if (edition.signLanguage || /\/(?:gebaerdensprache|dgs)(?:$|[/?])/.test(decodedId)) {
    return "sign_language";
  }
  if (edition.audioDescription || /\/audiodeskription(?:$|[/?])/.test(decodedId)) {
    return "audio_description";
  }
  if (edition.clearSpeech || /\/klare[-_]?sprache(?:$|[/?])/.test(decodedId)) {
    return "clear_speech";
  }
  if (edition.originalVersion || /\/originalversion(?:$|[/?])/.test(decodedId)) {
    return "original_version";
  }
  return "standard";
}

function hasQuerySelectorMismatch(media: readonly ArdMediaLike[], staleUrl: string): boolean {
  const stale = urlOriginAndPath(staleUrl);
  if (!stale) return false;
  const staleIdentity = stableUrlIdentity(staleUrl);
  return media.some((entry) => {
    const live = urlOriginAndPath(entry.url);
    return (
      live !== null &&
      live.originPath === stale.originPath &&
      stableUrlIdentity(entry.url) !== staleIdentity
    );
  });
}

function slotForDimensions(dim: { width: number; height: number } | null): {
  slot: ArdSlotKey;
  rank: number;
  pixels: number;
} | null {
  if (!dim) return null;
  const bucket = resolutionBucket(dim.width, dim.height);
  const pixels = dim.width * dim.height;
  if (bucket === "2160p" || bucket === "1080p") {
    return { slot: "url_video_hd", rank: resolutionRank(bucket), pixels };
  }
  if (bucket === "720p") {
    return { slot: "url_video", rank: resolutionRank(bucket), pixels };
  }
  // 576p, 480p, and smaller SD renditions (e.g. 480x270) belong in url_video_low.
  return { slot: "url_video_low", rank: resolutionRank(bucket), pixels };
}

/**
 * Resolve canonical live ARD Page-Gateway renditions when ARD re-published/re-encoded an item
 * under the same verified `ardVideoId` and the Filmliste carries stale CDN build paths.
 *
 * Fail-closed guards:
 * - Rejects any query-selector mismatch (`origin + pathname` matches a live entry with
 *   unrecognized query params such as `&audio=other`).
 * - Requires at least one active safe HTTPS Filmliste slot to share the exact `(origin, mediaClass)`
 *   of a declared live `source.media` entry (blocking foreign hosts, `.evil.invalid`, HTTP,
 *   credentials, ports, and `.m3u8` vs `.mp4` cross-class leaks).
 * - Filters strictly to unambiguous declared Page-Gateway renditions matching the Filmliste row's
 *   edition (`standard`, `audio_description`, `clear_speech`, `original_version`, and
 *   `sign_language` ONLY when backed by explicit Page-Gateway sign-language evidence:
 *   a `sign-language` stream, a DGS/Gebärdensprache media URL marker, or a `/gebaerdensprache`
 *   item ID — never relabeling unmarked standard renditions as DGS or vice-versa).
 */
export function selectLiveArdRenditions(
  media: ArdMedia[],
  item: ApiResultItem,
  signLanguageMedia: ArdMedia[] = []
): LiveArdCandidate[] {
  const catalogueEdition = classifyCatalogueArdEdition(item);
  const id = ardVideoId(item.url_website);
  const decodedId = id ? Buffer.from(id, "base64url").toString("utf8").toLowerCase() : "";
  const isDedicatedDgsItem = /\/(?:gebaerdensprache|dgs)(?:$|[/?])/.test(decodedId);

  const candidatePool: Array<{ entry: ArdMedia; fromSignLanguageStream: boolean }> =
    catalogueEdition === "sign_language"
      ? [
          ...signLanguageMedia.map((entry) => ({ entry, fromSignLanguageStream: true })),
          ...media
            .filter((entry) => isDedicatedDgsItem || isArdSignLanguageUrl(entry.url))
            .map((entry) => ({ entry, fromSignLanguageStream: false })),
        ]
      : media.map((entry) => ({ entry, fromSignLanguageStream: false }));

  if (candidatePool.length === 0) return [];
  const poolEntries = candidatePool.map((itemEntry) => itemEntry.entry);

  const activeSlots = ARD_SLOTS.map((slot) => ({
    slot,
    url: item[slot],
    mediaClass: urlMediaClass(item[slot]),
    parsed: urlOriginAndPath(item[slot]),
  })).filter(
    (
      entry
    ): entry is {
      slot: ArdSlotKey;
      url: string;
      mediaClass: MediaClass;
      parsed: { origin: string; originPath: string };
    } => Boolean(entry.url) && entry.mediaClass !== null && entry.parsed !== null
  );
  if (activeSlots.length === 0) return [];

  if (activeSlots.some((entry) => hasQuerySelectorMismatch(poolEntries, entry.url))) {
    return [];
  }

  const livePairs = new Set<string>();
  for (const { entry } of candidatePool) {
    const cls = entryMediaClass(entry);
    const parsed = urlOriginAndPath(entry.url);
    if (cls && parsed) livePairs.add(`${parsed.origin}|${cls}`);
  }

  const eligibleSlots = activeSlots.filter((entry) =>
    livePairs.has(`${entry.parsed.origin}|${entry.mediaClass}`)
  );
  if (eligibleSlots.length === 0) return [];

  const allowedPairs = new Set(eligibleSlots.map((s) => `${s.parsed.origin}|${s.mediaClass}`));

  const declaredLive: Array<{
    url: string;
    identity: string;
    mediaClass: MediaClass;
    audioLanguage: string;
    originalVersion: boolean;
    audioDescription: boolean;
    clearSpeech: boolean;
    fromSignLanguageStream: boolean;
    dim: { width: number; height: number } | null;
  }> = [];
  const seenIdentities = new Set<string>();

  for (const { entry, fromSignLanguageStream } of candidatePool) {
    const cls = entryMediaClass(entry);
    const parsed = urlOriginAndPath(entry.url);
    if (!cls || !parsed || !allowedPairs.has(`${parsed.origin}|${cls}`)) continue;

    const identity = stableUrlIdentity(entry.url);
    if (seenIdentities.has(identity)) continue;
    const scopeMedia = fromSignLanguageStream ? signLanguageMedia : media;
    const classified = classifyArdAudio(scopeMedia, entry.url);
    if (classified.status !== "declared") continue;

    seenIdentities.add(identity);
    declaredLive.push({
      url: entry.url,
      identity,
      mediaClass: cls,
      audioLanguage: classified.edition.audioLanguage,
      originalVersion: classified.edition.originalVersion,
      audioDescription: classified.edition.audioDescription,
      clearSpeech: classified.edition.clearSpeech,
      fromSignLanguageStream,
      dim: ardDimensions(scopeMedia, entry.url),
    });
  }
  if (declaredLive.length === 0) return [];

  let editionEntries = declaredLive.filter((entry) => {
    switch (catalogueEdition) {
      case "sign_language":
        return !entry.audioDescription && !entry.clearSpeech;
      case "audio_description":
        return entry.audioDescription;
      case "clear_speech":
        return entry.clearSpeech;
      case "original_version":
        return (
          !entry.audioDescription &&
          !entry.clearSpeech &&
          !isArdSignLanguageUrl(entry.url) &&
          (entry.originalVersion || entry.audioLanguage !== "de")
        );
      case "standard":
        return !entry.audioDescription && !entry.clearSpeech && !isArdSignLanguageUrl(entry.url);
    }
  });
  if (editionEntries.length === 0) return [];

  if (catalogueEdition === "original_version") {
    const languages = new Set(editionEntries.map((entry) => entry.audioLanguage));
    if (languages.size !== 1) return [];
  } else if (catalogueEdition === "standard") {
    // Prefer German non-OV standard entries whenever present so OV siblings never bleed into a
    // German catalogue row. Only when zero German standard entries exist (pure foreign-language
    // broadcast) accept a single unambiguous non-German language without relabeling it German.
    const germanStandard = editionEntries.filter(
      (entry) => !entry.originalVersion && entry.audioLanguage === "de"
    );
    if (germanStandard.length > 0) {
      editionEntries = germanStandard;
    } else {
      const languages = new Set(editionEntries.map((entry) => entry.audioLanguage));
      if (languages.size !== 1) return [];
    }
  } else {
    // AD, Clear Speech, and Sign Language prefer German when available; otherwise accept only a single language.
    const germanEntries = editionEntries.filter((entry) => entry.audioLanguage === "de");
    if (germanEntries.length > 0) {
      editionEntries = germanEntries;
    } else {
      const languages = new Set(editionEntries.map((entry) => entry.audioLanguage));
      if (languages.size !== 1) return [];
    }
  }

  // Prefer progressive MP4 when both MP4 and HLS stale slots are eligible; keep HLS if only HLS matched.
  const hasMp4 = editionEntries.some((entry) => entry.mediaClass === "mp4");
  const preferredEntries = hasMp4
    ? editionEntries.filter((entry) => entry.mediaClass === "mp4")
    : editionEntries;

  const fallbackStaleBySlot = new Map<ArdSlotKey, string>(
    eligibleSlots.map((entry) => [entry.slot, entry.url])
  );
  const firstEligibleStaleUrl = eligibleSlots[0].url;

  const bestBySlot = new Map<
    ArdSlotKey,
    {
      url: string;
      rank: number;
      pixels: number;
      staleSlotUrl: string;
      fromSignLanguageStream: boolean;
    }
  >();

  for (const entry of preferredEntries) {
    const bucket = slotForDimensions(entry.dim);
    const slot: ArdSlotKey = bucket?.slot ?? eligibleSlots[0].slot;
    const rank = bucket?.rank ?? 0;
    const pixels = bucket?.pixels ?? 0;
    const existing = bestBySlot.get(slot);
    if (
      !existing ||
      rank > existing.rank ||
      (rank === existing.rank && pixels > existing.pixels) ||
      (rank === existing.rank &&
        pixels === existing.pixels &&
        entry.url.localeCompare(existing.url) < 0)
    ) {
      bestBySlot.set(slot, {
        url: entry.url,
        rank,
        pixels,
        staleSlotUrl: fallbackStaleBySlot.get(slot) ?? firstEligibleStaleUrl,
        fromSignLanguageStream: entry.fromSignLanguageStream,
      });
    }
  }

  const output: LiveArdCandidate[] = [];
  for (const slot of ARD_SLOTS) {
    const picked = bestBySlot.get(slot);
    if (!picked) continue;
    output.push({
      slot,
      liveUrl: picked.url,
      staleSlotUrl: picked.staleSlotUrl,
      catalogueEdition,
      ...(picked.fromSignLanguageStream ? { fromSignLanguageStream: true } : {}),
    });
  }
  return output;
}

export interface ArdExpandedSlotFacts {
  classified: { status: string };
  hasEditionInfo: boolean;
  audioLanguage: string | null;
  hasDeclaredOriginalVersion: boolean;
  originalVersion: boolean;
  hasDeclaredTrackKind: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  audioEvidence?: SourceAudioEvidence;
  effectiveDim: { width: number; height: number } | null;
  bandwidthBps?: number | null;
  mediaCodecs?: SourceMediaCodecs;
  subtitleLanguages: string[];
  audioTracks: SourceAudioTrack[];
}

/** Assemble one single-slot expanded ARD rendition item or a fail-closed conflict placeholder. */
export function buildArdExpandedSlotItem(
  item: ApiResultItem,
  slot: ArdSlotKey,
  url: string,
  availability: SourceAvailability,
  resolved: ArdExpandedSlotFacts,
  subtitleTracks: SourceSubtitleTrack[],
  opts?: {
    resolvedFromUrl?: string;
    forceOriginalVersion?: boolean;
    forceSignLanguage?: boolean;
  }
): { expanded?: ApiResultItem; conflict?: ApiResultItem } {
  const slotBase: ApiResultItem = {
    ...item,
    url_video_hd: slot === "url_video_hd" ? url : "",
    url_video: slot === "url_video" ? url : "",
    url_video_low: slot === "url_video_low" ? url : "",
    ...(opts?.resolvedFromUrl ? { resolvedFromUrl: opts.resolvedFromUrl } : {}),
    sourceAvailability:
      availability.state === "declared_rights" ? { ...availability, urls: [url] } : availability,
  };
  if (!resolved.hasEditionInfo && !resolved.effectiveDim && !resolved.bandwidthBps) {
    return resolved.classified.status === "conflict" ? { conflict: slotBase } : {};
  }
  const originalVersion =
    resolved.originalVersion ||
    Boolean(opts?.forceOriginalVersion && resolved.audioLanguage !== "de");
  const signLanguage = resolved.signLanguage || Boolean(opts?.forceSignLanguage);
  const audioEvidence = signLanguage ? undefined : resolved.audioEvidence;
  return {
    expanded: {
      ...slotBase,
      ...(resolved.hasEditionInfo || signLanguage
        ? {
            ...(resolved.audioLanguage !== null ? { audioLanguage: resolved.audioLanguage } : {}),
            ...(resolved.hasDeclaredOriginalVersion || originalVersion ? { originalVersion } : {}),
            ...(resolved.hasDeclaredTrackKind || resolved.audioDescription
              ? { audioDescription: resolved.audioDescription }
              : {}),
            ...(signLanguage ? { signLanguage: true } : {}),
            ...(resolved.hasDeclaredTrackKind || resolved.clearSpeech
              ? { clearSpeech: resolved.clearSpeech }
              : {}),
            ...(audioEvidence ? { sourceAudioEvidence: audioEvidence } : {}),
          }
        : {}),
      ...(resolved.effectiveDim
        ? { sourceVideoDimensions: [{ url, ...resolved.effectiveDim }] }
        : {}),
      ...(resolved.bandwidthBps ? { bandwidthBps: resolved.bandwidthBps } : {}),
      ...(resolved.mediaCodecs ? { sourceMediaCodecs: resolved.mediaCodecs } : {}),
      ...(resolved.subtitleLanguages[0] ? { subtitleLanguage: resolved.subtitleLanguages[0] } : {}),
      ...(resolved.subtitleLanguages.length > 0
        ? { subtitleLanguages: resolved.subtitleLanguages }
        : {}),
      ...(subtitleTracks.length > 0 ? { sourceSubtitleTracks: subtitleTracks } : {}),
      ...(resolved.audioTracks.length > 0 ? { sourceAudioTracks: resolved.audioTracks } : {}),
    },
  };
}
