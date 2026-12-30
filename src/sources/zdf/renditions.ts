import type { SourceAvailability } from "@/lib/content-dates";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { stableUrlIdentity } from "@/lib/language-editions";
import { normalizeLanguageIso639_1 } from "@/lib/languages";
import { isProbeableMp4, probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import type { ApiResultItem } from "@/types";
import { mediaSourceIdentity } from "../enrichment-store";
import type {
  SourceAudioEvidence,
  SourceAudioTrack,
  SourceEnrichmentContext,
  SourceFacts,
  SourceMediaCodecs,
  SourceSubtitleTrack,
} from "../types";
import { buildEffectiveZdfAvailability } from "./ptmd";
import type { ZdfVideoSlot } from "./rendition-match";
import type { ZdfDocumentData } from "./types";
import { isSafeHttpsMediaUrl } from "./urls";

export {
  extractZdfOriginalAudioTrack,
  matchRenditionByUrl,
  pickBestDocumentRendition,
  reconcileZdfMp4Probe,
  type ZdfVideoSlot,
} from "./rendition-match";

interface ZdfResolvedMediaFacts {
  audioLanguage: string | null;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  width: number | null;
  height: number | null;
  bandwidthBps: number | null;
  mediaCodecs?: SourceMediaCodecs;
  subtitleTracks: SourceSubtitleTrack[];
  subtitleLanguages: string[];
  audioTracks: SourceAudioTrack[];
}

export interface ZdfEnrichedFactsInput extends ZdfResolvedMediaFacts {
  doc: ZdfDocumentData | null;
  urls: string[];
  primaryUrl: string;
  canonicalId: string | null | undefined;
}

export interface ZdfSlotItemFacts extends ZdfResolvedMediaFacts {
  effectiveAvailability: SourceAvailability | undefined;
  audioEvidence: SourceAudioEvidence | undefined;
}

/** Extract a validated HTTPS subtitle track from the Filmliste fallback URL. */
export function fallbackCatalogueSubtitle(item: ApiResultItem): SourceSubtitleTrack[] {
  const url = item.url_subtitle?.trim();
  if (!url || !isSafeHttpsMediaUrl(url)) return [];
  const lower = url.toLowerCase();
  const format = lower.includes(".vtt")
    ? "vtt"
    : lower.includes(".srt")
      ? "srt"
      : lower.includes("ttml")
        ? "ttml"
        : "xml";
  return [{ url, language: "deu", format }];
}

/** Merge subtitle tracks in priority order (`primary` first), deduplicating by canonical URL identity. */
export function mergeSubtitleTracks(
  primary: SourceSubtitleTrack[],
  fallback: SourceSubtitleTrack[]
): SourceSubtitleTrack[] {
  const seen = new Set<string>();
  const merged: SourceSubtitleTrack[] = [];
  for (const track of [...primary, ...fallback]) {
    const key = stableUrlIdentity(track.url);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(track);
  }
  return merged;
}

/** Collect distinct ISO 639-1 subtitle language codes, omitting undetermined (`und`) values. */
export function subtitleLanguageCodes(tracks: SourceSubtitleTrack[]): string[] {
  const codes = new Set<string>();
  for (const track of tracks) {
    const iso1 = normalizeLanguageIso639_1(track.language);
    if (iso1 && iso1 !== "und") codes.add(iso1);
  }
  return [...codes];
}

/** Overlay resolved `SourceFacts` onto a Filmliste item, restoring positive `bandwidthBps` from `extraJson`. */
export function applyFactsToItem(item: ApiResultItem, facts: SourceFacts): ApiResultItem {
  let bandwidthBps: number | undefined;
  if (facts.extraJson) {
    try {
      const parsed = JSON.parse(facts.extraJson) as { bandwidthBps?: unknown };
      if (typeof parsed.bandwidthBps === "number" && parsed.bandwidthBps > 0) {
        bandwidthBps = parsed.bandwidthBps;
      }
    } catch {
      bandwidthBps = undefined;
    }
  }
  return {
    ...item,
    ...(facts.audioLanguage !== null ? { audioLanguage: facts.audioLanguage } : {}),
    ...(facts.subtitleLanguage ? { subtitleLanguage: facts.subtitleLanguage } : {}),
    ...(facts.subtitleLanguages?.length ? { subtitleLanguages: facts.subtitleLanguages } : {}),
    ...(facts.subtitleTracks?.length ? { sourceSubtitleTracks: facts.subtitleTracks } : {}),
    ...(facts.audioTracks?.length ? { sourceAudioTracks: facts.audioTracks } : {}),
    ...(facts.mediaCodecs ? { sourceMediaCodecs: facts.mediaCodecs } : {}),
    ...(bandwidthBps ? { bandwidthBps } : {}),
    originalVersion: facts.originalVersion,
    ...(facts.audioDescription ? { audioDescription: true } : {}),
    ...(facts.signLanguage ? { signLanguage: true } : {}),
    ...(facts.clearSpeech ? { clearSpeech: true } : {}),
    ...(facts.videoDimensions?.length ? { sourceVideoDimensions: facts.videoDimensions } : {}),
    ...(facts.sourceAvailability ? { sourceAvailability: facts.sourceAvailability } : {}),
    ...(facts.sourceAudioEvidence ? { sourceAudioEvidence: facts.sourceAudioEvidence } : {}),
  };
}

/** Graceful Stage-3 fallback: bounded MP4 header probing + Filmliste subtitle preservation. */
export async function probeFallbackFacts(
  item: ApiResultItem,
  ctx: SourceEnrichmentContext
): Promise<SourceFacts | null> {
  const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
  const subtitleTracks = fallbackCatalogueSubtitle(item);
  const subtitleLanguages = subtitleLanguageCodes(subtitleTracks);

  const probeTarget = urls.find((url) => isProbeableMp4(url));
  if (!probeTarget && subtitleTracks.length === 0) return null;

  const probed = probeTarget
    ? await probeMp4MediaFacts(
        probeTarget,
        ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 4_000),
        true,
        undefined,
        ctx.signal
      )
    : null;
  const dim = probed?.videoDimensions ?? null;
  const audioLanguage = probed?.audioLanguage ?? item.audioLanguage ?? null;
  if (probeTarget && !audioLanguage && !dim && subtitleTracks.length === 0) return null;

  return {
    sourceModule: "zdf",
    audioLanguage,
    subtitleLanguage: subtitleLanguages[0] ?? null,
    subtitleLanguages,
    ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
    ...(probed?.mediaCodecs ? { mediaCodecs: probed.mediaCodecs } : {}),
    originalVersion: item.originalVersion ?? false,
    audioDescription: item.audioDescription ?? false,
    signLanguage: item.signLanguage ?? false,
    clearSpeech: item.clearSpeech ?? false,
    ...(probeTarget ? { width: dim?.width ?? null, height: dim?.height ?? null } : {}),
    ...(probeTarget && dim ? { videoDimensions: [{ url: probeTarget, ...dim }] } : {}),
    status: "ok",
  };
}

/** Build `zdf_media` audio evidence only for verified non-AD, non-DGS German standard renditions. */
export function buildZdfAudioEvidence(
  audioLanguage: string | null,
  audioDescription: boolean,
  signLanguage: boolean,
  url: string,
  canonicalId: string | null | undefined
): SourceAudioEvidence | undefined {
  if (audioLanguage !== "de" || audioDescription || signLanguage || !url || !canonicalId) {
    return undefined;
  }
  return {
    provider: "zdf_media" as const,
    videoId: canonicalId,
    language: "de",
    mediaIdentity: mediaSourceIdentity(url),
  };
}

/** Assemble Stage-1/Stage-2 ZDF `SourceFacts` with persisted extra payload, availability, and audio evidence. */
export function buildZdfEnrichedFacts(input: ZdfEnrichedFactsInput): SourceFacts {
  const videoDimensions =
    input.width && input.height && input.primaryUrl
      ? [{ url: input.primaryUrl, width: input.width, height: input.height }]
      : undefined;
  const effectiveAvailability = buildEffectiveZdfAvailability(input.doc, input.urls);

  const extraPayload: Record<string, unknown> = {};
  if (input.bandwidthBps && input.bandwidthBps > 0) extraPayload.bandwidthBps = input.bandwidthBps;
  if (input.subtitleTracks.length > 0) extraPayload.subtitleTracks = input.subtitleTracks;
  if (input.audioTracks.length > 0) extraPayload.audioTracks = input.audioTracks;
  if (input.mediaCodecs) extraPayload.mediaCodecs = input.mediaCodecs;

  const audioEvidence = buildZdfAudioEvidence(
    input.audioLanguage,
    input.audioDescription,
    input.signLanguage,
    input.primaryUrl,
    input.canonicalId
  );
  return {
    sourceModule: "zdf",
    audioLanguage: input.audioLanguage,
    subtitleLanguage: input.subtitleLanguages[0] ?? null,
    subtitleLanguages: input.subtitleLanguages,
    ...(input.subtitleTracks.length > 0 ? { subtitleTracks: input.subtitleTracks } : {}),
    ...(input.audioTracks.length > 0 ? { audioTracks: input.audioTracks } : {}),
    ...(input.mediaCodecs ? { mediaCodecs: input.mediaCodecs } : {}),
    originalVersion: input.originalVersion,
    audioDescription: input.audioDescription,
    signLanguage: input.signLanguage,
    clearSpeech: input.clearSpeech,
    width: input.width,
    height: input.height,
    ...(videoDimensions ? { videoDimensions } : {}),
    availableUntil: input.doc?.availableUntil ?? null,
    ...(effectiveAvailability ? { sourceAvailability: effectiveAvailability } : {}),
    ...(audioEvidence ? { sourceAudioEvidence: audioEvidence } : {}),
    ...(Object.keys(extraPayload).length > 0 ? { extraJson: JSON.stringify(extraPayload) } : {}),
    status: "ok",
  };
}

/** Materialize a single-slot Filmliste item carrying only `slot`'s media URL and verified facts. */
export function buildZdfSlotItem(
  item: ApiResultItem,
  slot: ZdfVideoSlot,
  url: string,
  facts: ZdfSlotItemFacts
): ApiResultItem {
  return {
    ...item,
    url_video_hd: slot === "url_video_hd" ? url : "",
    url_video: slot === "url_video" ? url : "",
    url_video_low: slot === "url_video_low" ? url : "",
    ...(facts.audioLanguage !== null ? { audioLanguage: facts.audioLanguage } : {}),
    ...(facts.subtitleLanguages[0] ? { subtitleLanguage: facts.subtitleLanguages[0] } : {}),
    ...(facts.subtitleLanguages.length > 0 ? { subtitleLanguages: facts.subtitleLanguages } : {}),
    ...(facts.subtitleTracks.length > 0 ? { sourceSubtitleTracks: facts.subtitleTracks } : {}),
    ...(facts.audioTracks.length > 0 ? { sourceAudioTracks: facts.audioTracks } : {}),
    ...(facts.mediaCodecs ? { sourceMediaCodecs: facts.mediaCodecs } : {}),
    originalVersion: facts.originalVersion,
    ...(facts.audioDescription ? { audioDescription: true } : {}),
    ...(facts.signLanguage ? { signLanguage: true } : {}),
    ...(facts.clearSpeech ? { clearSpeech: true } : {}),
    ...(facts.width && facts.height
      ? { sourceVideoDimensions: [{ url, width: facts.width, height: facts.height }] }
      : {}),
    ...(facts.bandwidthBps ? { bandwidthBps: facts.bandwidthBps } : {}),
    ...(facts.effectiveAvailability ? { sourceAvailability: facts.effectiveAvailability } : {}),
    ...(facts.audioEvidence ? { sourceAudioEvidence: facts.audioEvidence } : {}),
  };
}
