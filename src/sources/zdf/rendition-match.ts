import { HttpRequestBudget } from "@/lib/fetch-retry";
import { stableUrlIdentity } from "@/lib/language-editions";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { lookupLanguage } from "@/lib/languages";
import { isProbeableMp4, probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import type { SourceAudioTrack, SourceMediaCodecs } from "../types";
import type { ZdfDocumentData, ZdfMediaRendition } from "./types";
import { isZdfProgressiveMp4, zdfAudioEditionStem, zdfFilenameBitrateKbps } from "./urls";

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
  return null;
}

/**
 * Reconcile progressive MP4 header facts against Stage-1/Stage-2 metadata.
 * Probes only when dimensions or language are missing or when a stem-matched rendition needs
 * independent MP4 verification; fails closed (`audioLanguage: null`) on a stem-match language
 * conflict and keeps prior facts if range probing fails or remaining budget is insufficient.
 */
export async function reconcileZdfMp4Probe(input: ZdfMp4ProbeReconciliationInput): Promise<{
  width: number | null;
  height: number | null;
  audioLanguage: string | null;
  mediaCodecs?: SourceMediaCodecs;
}> {
  let { width, height, audioLanguage } = input;
  let mediaCodecs: SourceMediaCodecs | undefined;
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
    if (probed.mediaCodecs) {
      mediaCodecs = probed.mediaCodecs;
    }
    if (!audioLanguage && probed.audioLanguage) {
      audioLanguage = probed.audioLanguage;
    } else if (
      input.isStemMatch &&
      audioLanguage &&
      probed.audioLanguage &&
      audioLanguage !== probed.audioLanguage
    ) {
      audioLanguage = null;
    }
  } catch {
    /* Keep Stage-1 facts or neutral slot when MP4 range probe fails. */
  }
  return { width, height, audioLanguage, ...(mediaCodecs ? { mediaCodecs } : {}) };
}

/**
 * Pick deterministically the smallest progressive MP4 rendition carrying a verified
 * non-German standard original audio track (`audioKind === "original"`, never AD/DGS/KS).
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
