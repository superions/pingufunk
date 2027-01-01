import { HttpRequestBudget } from "@/lib/fetch-retry";
import type { SourceAvailability } from "@/lib/content-dates";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { lookupLanguage, normalizeLanguageIso639_1 } from "@/lib/languages";
import { stableUrlIdentity } from "@/lib/language-editions";
import { isProbeableMp4, probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import { resolveStreamingProxyUrl } from "@/lib/proxy-routing";
import type { ApiResultItem } from "@/types";
import { mediaSourceIdentity } from "../enrichment-store";
import type {
  SourceAudioEvidence,
  SourceAudioTrack,
  SourceEnrichmentContext,
  SourceFacts,
  SourceSubtitleTrack,
} from "../types";
import { buildEffectiveZdfAvailability } from "./ptmd";
import type { ZdfDocumentData, ZdfMediaRendition } from "./types";
import {
  isSafeHttpsMediaUrl,
  isZdfProgressiveMp4,
  zdfAudioEditionStem,
  zdfFilenameBitrateKbps,
} from "./urls";

export type ZdfVideoSlot = "url_video_hd" | "url_video" | "url_video_low";

export type ZdfRenditionMatch =
  | { status: "matched"; rendition: ZdfMediaRendition; exactUrl: boolean }
  | { status: "conflict" }
  | { status: "none" };

export interface ZdfMp4ProbeReconciliationInput {
  url: string;
  width: number | null;
  height: number | null;
  audioLanguage: string | null;
  /** True when the rendition came from a SmartTV/Web profile stem match rather than an exact URL match. */
  isStemMatch: boolean;
  budget: HttpRequestBudget;
  signal?: AbortSignal;
  /** Optional minimum remaining budget attempts required before starting a range probe. */
  minRemainingAttempts?: number;
}

interface ZdfResolvedMediaFacts {
  audioLanguage: string | null;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  width: number | null;
  height: number | null;
  bandwidthBps: number | null;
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

/**
 * Match a candidate media URL against PTMD renditions by exact canonical URL first, then by
 * progressive MP4 audio-channel stem (`_a1a2`, `_a3a4`, `_a5a6`).
 * Fails closed (`conflict`) if matching renditions disagree on language or audio edition; stem
 * matches null dimensions and bitrate so MP4 probing verifies the real target file.
 */
export function matchRenditionByUrl(
  renditions: ZdfMediaRendition[],
  url: string
): ZdfRenditionMatch {
  const targetId = stableUrlIdentity(url);
  const exactMatches = renditions.filter((entry) => stableUrlIdentity(entry.url) === targetId);
  if (exactMatches.length > 0) {
    // Fail closed on conflicting audio editions for the exact same media URL.
    const distinctKinds = new Set(
      exactMatches.map((m) => `${m.audioLanguage ?? ""}:${m.audioKind}`)
    );
    return distinctKinds.size === 1
      ? { status: "matched", rendition: exactMatches[0], exactUrl: true }
      : { status: "conflict" };
  }

  // Filmliste lists ZDF SmartTV progressive profiles (`_6660k_p37v17.mp4`) while PTMD lists
  // web profiles (`_6628k_p61v17.mp4`). Match by canonical asset + audio-channel stem (`_a1a2`,
  // `_a3a4`, `_a5a6`) for edition metadata ONLY, nulling dimensions/bitrate so MP4 probing
  // measures the real target file and cross-checks its language track.
  const targetStem = zdfAudioEditionStem(url);
  if (!targetStem) return { status: "none" };
  const stemMatches = renditions.filter(
    (entry) => entry.protocol === "mp4" && zdfAudioEditionStem(entry.url) === targetStem
  );
  if (stemMatches.length === 0) return { status: "none" };
  const distinctKinds = new Set(stemMatches.map((m) => `${m.audioLanguage ?? ""}:${m.audioKind}`));
  if (distinctKinds.size !== 1) return { status: "conflict" };
  return {
    status: "matched",
    rendition: { ...stemMatches[0], width: null, height: null, bandwidthBps: null },
    exactUrl: false,
  };
}

/**
 * Select the highest-priority document rendition matching `urls` in order.
 * Fails closed on any conflict and never borrows an unrelated rendition for an unmatched URL.
 */
export function pickBestDocumentRendition(
  doc: ZdfDocumentData,
  urls: string[]
): { rendition: ZdfMediaRendition; exactUrl: boolean; matchedUrl: string } | null {
  for (const url of urls) {
    const match = matchRenditionByUrl(doc.renditions, url);
    if (match.status === "matched") {
      return { rendition: match.rendition, exactUrl: match.exactUrl, matchedUrl: url };
    }
    if (match.status === "conflict") return null;
  }
  // Never borrow an unrelated standard German rendition for an unmatched URL (e.g. OV/AD MP4).
  return null;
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

/**
 * Reconcile progressive MP4 header facts against Stage-1/Stage-2 metadata.
 * Probes only when dimensions or language are missing or when a stem-matched rendition needs
 * independent MP4 verification; fails closed (`audioLanguage: null`) on a stem-match language
 * conflict and keeps prior facts if range probing fails or remaining budget is insufficient.
 */
export async function reconcileZdfMp4Probe(
  input: ZdfMp4ProbeReconciliationInput
): Promise<{ width: number | null; height: number | null; audioLanguage: string | null }> {
  let { width, height, audioLanguage } = input;
  const needsMp4Probe = !width || !height || !audioLanguage || input.isStemMatch;
  if (!needsMp4Probe || !input.url || !isProbeableMp4(input.url)) {
    return { width, height, audioLanguage };
  }
  if (
    input.minRemainingAttempts !== undefined &&
    input.budget.remainingAttempts < input.minRemainingAttempts
  ) {
    return { width, height, audioLanguage };
  }

  try {
    const proxyUrl = await resolveStreamingProxyUrl("default", input.url);
    const probed = await probeMp4MediaFacts(
      input.url,
      input.budget,
      true,
      undefined,
      input.signal,
      undefined,
      proxyUrl
    );
    if (!width || !height) {
      width = probed.videoDimensions?.width ?? width;
      height = probed.videoDimensions?.height ?? height;
    }
    if (!audioLanguage && probed.audioLanguage) {
      audioLanguage = probed.audioLanguage;
    } else if (
      input.isStemMatch &&
      audioLanguage &&
      probed.audioLanguage &&
      audioLanguage !== probed.audioLanguage
    ) {
      // Fail closed if stem-matched PTMD language conflicts with the actual MP4 track.
      audioLanguage = null;
    }
  } catch {
    /* Keep Stage-1 facts or neutral slot when MP4 range probe fails. */
  }
  return { width, height, audioLanguage };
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

  let probed: Awaited<ReturnType<typeof probeMp4MediaFacts>> | null = null;
  if (probeTarget) {
    try {
      const proxyUrl = await resolveStreamingProxyUrl("default", probeTarget);
      probed = await probeMp4MediaFacts(
        probeTarget,
        ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 4_000),
        true,
        undefined,
        ctx.signal,
        undefined,
        proxyUrl
      );
    } catch {
      /* Preserve Filmliste subtitle fallback when MP4 range probe or DNS fails. */
      probed = null;
    }
  }
  const dim = probed?.videoDimensions ?? null;
  const audioLanguage = probed?.audioLanguage ?? item.audioLanguage ?? null;
  if (probeTarget && !audioLanguage && !dim && subtitleTracks.length === 0) return null;

  return {
    sourceModule: "zdf",
    audioLanguage,
    subtitleLanguage: subtitleLanguages[0] ?? null,
    subtitleLanguages,
    ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
    originalVersion: item.originalVersion ?? false,
    audioDescription: item.audioDescription ?? false,
    signLanguage: item.signLanguage ?? false,
    clearSpeech: item.clearSpeech ?? false,
    ...(probeTarget ? { width: dim?.width ?? null, height: dim?.height ?? null } : {}),
    ...(probeTarget && dim ? { videoDimensions: [{ url: probeTarget, ...dim }] } : {}),
    status: "ok",
  };
}

/**
 * Pick deterministically the smallest progressive MP4 rendition carrying a verified
 * non-German standard original audio track (`audioKind === "original"`, never AD/DGS/KS).
 * Orders ascending by smallest data size: explicit `bandwidthBps` (fallback: filename
 * `_(\d+)k_` bitrate in bps), explicit `bandwidthBps`, filename bitrate token,
 * `width * height`, and `url.localeCompare` as stable tie-breaker.
 */
export function extractZdfOriginalAudioTrack(
  renditions: ZdfMediaRendition[]
): SourceAudioTrack | null {
  const MAX = Number.MAX_SAFE_INTEGER;
  const candidates = renditions
    .flatMap((entry) => {
      if (
        entry.protocol !== "mp4" ||
        !isZdfProgressiveMp4(entry.url) ||
        entry.audioKind !== "original" ||
        entry.audioDescription ||
        entry.signLanguage ||
        entry.clearSpeech ||
        !entry.audioLanguage ||
        isGermanLanguageCode(entry.audioLanguage)
      ) {
        return [];
      }
      const langEntry = lookupLanguage(entry.audioLanguage);
      if (!langEntry || langEntry.iso639_1 === "und" || langEntry.iso639_1 === "multi") return [];
      const explicitBps =
        entry.bandwidthBps && Number.isFinite(entry.bandwidthBps) && entry.bandwidthBps > 0
          ? entry.bandwidthBps
          : MAX;
      const tokenKbps = zdfFilenameBitrateKbps(entry.url) ?? MAX;
      const effectiveBps =
        explicitBps < MAX ? explicitBps : tokenKbps < MAX ? tokenKbps * 1000 : MAX;
      const pixels =
        entry.width && entry.height && entry.width > 0 && entry.height > 0
          ? entry.width * entry.height
          : MAX;
      return [{ url: entry.url, langEntry, effectiveBps, explicitBps, tokenKbps, pixels }];
    })
    .sort(
      (a, b) =>
        a.effectiveBps - b.effectiveBps ||
        a.explicitBps - b.explicitBps ||
        a.tokenKbps - b.tokenKbps ||
        a.pixels - b.pixels ||
        a.url.localeCompare(b.url)
    );

  const smallest = candidates[0];
  return smallest
    ? {
        language: smallest.langEntry.iso639_2t,
        kind: "original",
        url: smallest.url,
        label: `Originalton (${smallest.langEntry.germanName})`,
      }
    : null;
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
