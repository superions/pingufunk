import { HttpRequestBudget } from "@/lib/fetch-retry";
import type { SourceAvailability } from "@/lib/content-dates";
import { normalizeLanguageIso639_1 } from "@/lib/languages";
import { stableUrlIdentity } from "@/lib/language-editions";
import { isProbeableMp4, probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import type { ApiResultItem } from "@/types";
import { mediaSourceIdentity } from "../enrichment-store";
import type {
  SourceAudioEvidence,
  SourceAudioTrack,
  SourceEnrichmentContext,
  SourceFacts,
  SourceSubtitleTrack,
} from "../types";
import { buildZdfAvailability } from "./ptmd";
import type { ZdfDocumentData, ZdfMediaRendition } from "./types";
import { isSafeHttpsMediaUrl, zdfAudioEditionStem } from "./urls";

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

export interface ZdfEnrichedFactsInput {
  doc: ZdfDocumentData | null;
  urls: string[];
  primaryUrl: string;
  canonicalId: string | null | undefined;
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

export interface ZdfSlotItemFacts {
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
): { rendition: ZdfMediaRendition; exactUrl: boolean } | null {
  for (const url of urls) {
    const match = matchRenditionByUrl(doc.renditions, url);
    if (match.status === "matched") {
      return { rendition: match.rendition, exactUrl: match.exactUrl };
    }
    if (match.status === "conflict") return null;
  }
  // Never borrow an unrelated standard German rendition for an unmatched URL (e.g. OV/AD MP4).
  return null;
}

/** Preserve page-declared expiry and include Filmliste URLs alongside PTMD rendition URLs. */
export function buildEffectiveZdfAvailability(
  doc: ZdfDocumentData | null,
  urls: string[]
): SourceAvailability | undefined {
  if (!doc) return undefined;
  const beginsSec = doc.availableFrom ? doc.availableFrom.getTime() / 1000 : null;
  const endsSec = doc.availableUntil ? doc.availableUntil.getTime() / 1000 : null;
  if (beginsSec === null && endsSec === null) {
    return doc.availability.state === "declared_rights" ? doc.availability : undefined;
  }
  const combinedUrls = [...doc.renditions.map((r) => r.url), ...urls];
  return buildZdfAvailability(beginsSec, endsSec, combinedUrls, Date.now() / 1000);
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
    const probed = await probeMp4MediaFacts(input.url, input.budget, true, undefined, input.signal);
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
  if (!probeTarget) {
    if (subtitleTracks.length === 0) return null;
    return {
      sourceModule: "zdf",
      audioLanguage: item.audioLanguage ?? null,
      subtitleLanguage: subtitleLanguages[0] ?? null,
      subtitleLanguages,
      subtitleTracks,
      originalVersion: item.originalVersion ?? false,
      audioDescription: item.audioDescription ?? false,
      signLanguage: item.signLanguage ?? false,
      clearSpeech: item.clearSpeech ?? false,
      status: "ok",
    };
  }

  const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 4_000);
  const probed = await probeMp4MediaFacts(probeTarget, budget, true, undefined, ctx.signal);
  const dim = probed.videoDimensions;
  const audioLanguage = probed.audioLanguage ?? item.audioLanguage ?? null;
  if (!audioLanguage && !dim && subtitleTracks.length === 0) return null;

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
    width: dim?.width ?? null,
    height: dim?.height ?? null,
    ...(dim ? { videoDimensions: [{ url: probeTarget, ...dim }] } : {}),
    status: "ok",
  };
}

/** Assemble Stage-1/Stage-2 ZDF `SourceFacts` with persisted extra payload, availability, and audio evidence. */
export function buildZdfEnrichedFacts(input: ZdfEnrichedFactsInput): SourceFacts {
  const {
    doc,
    urls,
    primaryUrl,
    canonicalId,
    audioLanguage,
    originalVersion,
    audioDescription,
    signLanguage,
    clearSpeech,
    width,
    height,
    bandwidthBps,
    subtitleTracks,
    subtitleLanguages,
    audioTracks,
  } = input;
  const videoDimensions =
    width && height && primaryUrl ? [{ url: primaryUrl, width, height }] : undefined;
  const effectiveAvailability = buildEffectiveZdfAvailability(doc, urls);

  const extraPayload: Record<string, unknown> = {};
  if (bandwidthBps && bandwidthBps > 0) extraPayload.bandwidthBps = bandwidthBps;
  if (subtitleTracks.length > 0) extraPayload.subtitleTracks = subtitleTracks;
  if (audioTracks.length > 0) extraPayload.audioTracks = audioTracks;

  const audioEvidence = buildZdfAudioEvidence(
    audioLanguage,
    audioDescription,
    signLanguage,
    primaryUrl,
    canonicalId
  );
  return {
    sourceModule: "zdf",
    audioLanguage,
    subtitleLanguage: subtitleLanguages[0] ?? null,
    subtitleLanguages,
    ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
    ...(audioTracks.length > 0 ? { audioTracks } : {}),
    originalVersion,
    audioDescription,
    signLanguage,
    clearSpeech,
    width,
    height,
    ...(videoDimensions ? { videoDimensions } : {}),
    availableUntil: doc?.availableUntil ?? null,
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
