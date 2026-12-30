import { HttpRequestBudget } from "@/lib/fetch-retry";
import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { classifyLanguageEdition, stableUrlIdentity } from "@/lib/language-editions";
import { normalizeLanguageIso639_1 } from "@/lib/languages";
import {
  isProbeableBroadcasterHls,
  isProbeableMp4,
  probeMp4MediaFacts,
} from "@/lib/mp4-audio-language";
import type { ApiResultItem } from "@/types";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  inferDirectSubtitleFormat,
  type SourceAudioTrack,
  type SourceEnrichmentContext,
  type SourceFacts,
  type SourceMediaCodecs,
  type SourceModule,
  type SourceSubtitleTrack,
} from "../types";
import { probeGenericBroadcasterHls } from "./hls";

const GENERIC_SLOTS = ["url_video_hd", "url_video", "url_video_low"] as const;
type GenericSlot = (typeof GENERIC_SLOTS)[number];

interface ProbedSlotFacts {
  url: string;
  audioLanguage: string | null;
  width: number | null;
  height: number | null;
  bandwidthBps: number | null;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  audioTracks: SourceAudioTrack[];
  subtitleTracks: SourceSubtitleTrack[];
  subtitleLanguages: string[];
  mediaCodecs?: SourceMediaCodecs;
}

function isSafeHttpsSubtitleUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !isPrivateOrLoopbackHostname(url.hostname)
    );
  } catch {
    return false;
  }
}

function extractCatalogueSubtitleTracks(item: ApiResultItem): SourceSubtitleTrack[] {
  const raw = item.url_subtitle?.trim();
  if (!raw || !isSafeHttpsSubtitleUrl(raw)) return [];
  const isHls = /\.m3u8$/i.test(new URL(raw).pathname);
  return [
    {
      url: raw,
      language: "deu",
      format: isHls ? "hls" : inferDirectSubtitleFormat(raw),
    },
  ];
}

function mergeSubtitleTracks(
  primary: SourceSubtitleTrack[],
  fallback: SourceSubtitleTrack[]
): SourceSubtitleTrack[] {
  const seen = new Set<string>();
  const out: SourceSubtitleTrack[] = [];
  for (const track of [...primary, ...fallback]) {
    const key = stableUrlIdentity(track.url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(track);
  }
  return out;
}

function collectSubtitleLanguageCodes(
  tracks: SourceSubtitleTrack[],
  extraIso1: string[] = []
): string[] {
  const codes = new Set<string>();
  for (const track of tracks) {
    const iso1 = normalizeLanguageIso639_1(track.language);
    if (iso1 && iso1 !== "und" && iso1 !== "multi") codes.add(iso1);
  }
  for (const code of extraIso1) {
    const iso1 = normalizeLanguageIso639_1(code);
    if (iso1 && iso1 !== "und" && iso1 !== "multi") codes.add(iso1);
  }
  return [...codes];
}

function hasRemainingBudget(budget: HttpRequestBudget, signal?: AbortSignal): boolean {
  return !signal?.aborted && budget.remainingAttempts > 0 && Date.now() < budget.deadlineAt;
}

async function probeGenericSlot(
  url: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<ProbedSlotFacts | null> {
  if (!hasRemainingBudget(budget, signal)) return null;
  if (isProbeableMp4(url)) {
    const facts = await probeMp4MediaFacts(url, budget, true, undefined, signal);
    const dim = facts.videoDimensions;
    if (!facts.audioLanguage && !dim && !facts.mediaCodecs) return null;
    return {
      url,
      audioLanguage: facts.audioLanguage,
      width: dim?.width ?? null,
      height: dim?.height ?? null,
      bandwidthBps: null,
      originalVersion: false,
      audioDescription: false,
      signLanguage: false,
      clearSpeech: false,
      audioTracks: [],
      subtitleTracks: [],
      subtitleLanguages: [],
      ...(facts.mediaCodecs ? { mediaCodecs: facts.mediaCodecs } : {}),
    };
  }
  if (isProbeableBroadcasterHls(url)) {
    const hls = await probeGenericBroadcasterHls(url, budget, signal);
    if (!hls) return null;
    return {
      url,
      audioLanguage: hls.audioLanguage,
      width: hls.width,
      height: hls.height,
      bandwidthBps: hls.bandwidthBps,
      originalVersion: hls.originalVersion,
      audioDescription: hls.audioDescription,
      signLanguage: hls.signLanguage,
      clearSpeech: hls.clearSpeech,
      audioTracks: hls.audioTracks,
      subtitleTracks: hls.subtitleTracks,
      subtitleLanguages: hls.subtitleLanguages,
      ...(hls.mediaCodecs ? { mediaCodecs: hls.mediaCodecs } : {}),
    };
  }
  return null;
}

async function probeAllGenericSlots(
  item: ApiResultItem,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<Map<GenericSlot, ProbedSlotFacts>> {
  const probedBySlot = new Map<GenericSlot, ProbedSlotFacts>();
  const probedByUrl = new Map<string, ProbedSlotFacts | null>();

  for (const slot of GENERIC_SLOTS) {
    const url = item[slot];
    if (!url || (!isProbeableMp4(url) && !isProbeableBroadcasterHls(url))) continue;
    let probed: ProbedSlotFacts | null;
    if (probedByUrl.has(url)) {
      probed = probedByUrl.get(url) ?? null;
    } else {
      probed = await probeGenericSlot(url, budget, signal);
      probedByUrl.set(url, probed);
    }
    if (probed) probedBySlot.set(slot, probed);
  }
  return probedBySlot;
}

/**
 * Fallback source module for generic public-service broadcasters (KiKA, Phoenix, Funk, DW, etc.).
 * Preserves Filmliste `url_subtitle`, applies title-based AD/DGS/KS/OV classification, and runs
 * bounded multi-slot MP4 header + allowlisted broadcaster HLS master-manifest enrichment.
 */
export const genericSource: SourceModule = {
  id: "generic",
  displayName: "Generic",
  name: "Mediathek Generic",
  description: "KiKA, Phoenix, Funk, DW und weitere generische Mediathek-Sender (MP4-/HLS-Probing)",
  supportsStreaming: false,
  enrichmentProfile: {
    ...DEFAULT_HTTP_ENRICHMENT_PROFILE,
    fallbackToGeneric: false,
  },
  matches(_item: ApiResultItem): boolean {
    return true;
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 4_000);
    const probedBySlot = await probeAllGenericSlots(item, budget, ctx.signal);
    const probedSlots = [...probedBySlot.values()];
    const primary = probedSlots[0] ?? null;

    const catalogueSubs = extractCatalogueSubtitleTracks(item);
    const subtitleTracks = mergeSubtitleTracks(
      probedSlots.flatMap((slot) => slot.subtitleTracks),
      catalogueSubs
    );
    const subtitleLanguages = collectSubtitleLanguageCodes(
      subtitleTracks,
      probedSlots.flatMap((slot) => slot.subtitleLanguages)
    );
    const titleEdition = classifyLanguageEdition({ ...item, audioLanguage: undefined });

    const audioLanguage =
      primary?.audioLanguage ??
      probedSlots.find((s) => s.audioLanguage)?.audioLanguage ??
      item.audioLanguage ??
      null;
    const videoDimensions = probedSlots
      .filter((s) => s.width !== null && s.height !== null)
      .map((s) => ({ url: s.url, width: s.width!, height: s.height! }));
    const primaryDim = videoDimensions[0] ?? null;
    const mediaCodecs = primary?.mediaCodecs ?? probedSlots.find((s) => s.mediaCodecs)?.mediaCodecs;
    const bandwidthBps = primary?.bandwidthBps ?? null;
    const audioTracks = primary?.audioTracks ?? [];

    const originalVersion = Boolean(primary?.originalVersion || titleEdition.originalVersion);
    const audioDescription = Boolean(primary?.audioDescription || titleEdition.audioDescription);
    const signLanguage = Boolean(primary?.signLanguage || titleEdition.signLanguage);
    const clearSpeech = Boolean(primary?.clearSpeech || titleEdition.clearSpeech);

    const hasFacts = Boolean(
      audioLanguage ||
      videoDimensions.length > 0 ||
      mediaCodecs ||
      bandwidthBps ||
      audioTracks.length > 0 ||
      subtitleTracks.length > 0 ||
      originalVersion ||
      audioDescription ||
      signLanguage ||
      clearSpeech
    );
    if (!hasFacts) return null;

    const extraPayload: Record<string, unknown> = {};
    if (bandwidthBps && bandwidthBps > 0) extraPayload.bandwidthBps = bandwidthBps;
    if (subtitleTracks.length > 0) extraPayload.subtitleTracks = subtitleTracks;
    if (audioTracks.length > 0) extraPayload.audioTracks = audioTracks;
    if (mediaCodecs) extraPayload.mediaCodecs = mediaCodecs;

    return {
      sourceModule: "generic",
      audioLanguage,
      ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
      ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
      ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
      ...(audioTracks.length > 0 ? { audioTracks } : {}),
      ...(mediaCodecs ? { mediaCodecs } : {}),
      originalVersion,
      audioDescription,
      signLanguage,
      clearSpeech,
      width: primaryDim?.width ?? null,
      height: primaryDim?.height ?? null,
      ...(videoDimensions.length > 0 ? { videoDimensions } : {}),
      ...(Object.keys(extraPayload).length > 0 ? { extraJson: JSON.stringify(extraPayload) } : {}),
      status: "ok",
    };
  },
  async enrichRenditions(
    item: ApiResultItem,
    ctx: SourceEnrichmentContext
  ): Promise<ApiResultItem[] | null> {
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 4_000);
    const probedBySlot = await probeAllGenericSlots(item, budget, ctx.signal);
    const catalogueSubs = extractCatalogueSubtitleTracks(item);
    const titleEdition = classifyLanguageEdition({ ...item, audioLanguage: undefined });
    const hasTitleEditionFlags =
      titleEdition.originalVersion ||
      titleEdition.audioDescription ||
      titleEdition.signLanguage ||
      titleEdition.clearSpeech;

    if (probedBySlot.size === 0) {
      if (catalogueSubs.length === 0 && !hasTitleEditionFlags) return null;
      const subtitleLanguages = collectSubtitleLanguageCodes(catalogueSubs);
      return [
        {
          ...item,
          ...(titleEdition.originalVersion ? { originalVersion: true } : {}),
          ...(titleEdition.audioDescription ? { audioDescription: true } : {}),
          ...(titleEdition.signLanguage ? { signLanguage: true } : {}),
          ...(titleEdition.clearSpeech ? { clearSpeech: true } : {}),
          ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
          ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
          ...(catalogueSubs.length > 0 ? { sourceSubtitleTracks: catalogueSubs } : {}),
        },
      ];
    }

    const activeSlots = GENERIC_SLOTS.filter((slot) => Boolean(item[slot]));
    const output: ApiResultItem[] = [];
    for (const slot of activeSlots) {
      const url = item[slot];
      const probed = probedBySlot.get(slot);
      if (!probed) continue;
      const subtitleTracks = mergeSubtitleTracks(probed.subtitleTracks, catalogueSubs);
      const subtitleLanguages = collectSubtitleLanguageCodes(
        subtitleTracks,
        probed.subtitleLanguages
      );
      const originalVersion = Boolean(probed.originalVersion || titleEdition.originalVersion);
      const audioDescription = Boolean(probed.audioDescription || titleEdition.audioDescription);
      const signLanguage = Boolean(probed.signLanguage || titleEdition.signLanguage);
      const clearSpeech = Boolean(probed.clearSpeech || titleEdition.clearSpeech);
      output.push({
        ...item,
        url_video_hd: slot === "url_video_hd" ? url : "",
        url_video: slot === "url_video" ? url : "",
        url_video_low: slot === "url_video_low" ? url : "",
        ...(probed.audioLanguage !== null ? { audioLanguage: probed.audioLanguage } : {}),
        ...(originalVersion ? { originalVersion: true } : {}),
        ...(audioDescription ? { audioDescription: true } : {}),
        ...(signLanguage ? { signLanguage: true } : {}),
        ...(clearSpeech ? { clearSpeech: true } : {}),
        ...(probed.width !== null && probed.height !== null
          ? { sourceVideoDimensions: [{ url, width: probed.width, height: probed.height }] }
          : {}),
        ...(probed.bandwidthBps ? { bandwidthBps: probed.bandwidthBps } : {}),
        ...(probed.mediaCodecs ? { sourceMediaCodecs: probed.mediaCodecs } : {}),
        ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
        ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
        ...(subtitleTracks.length > 0 ? { sourceSubtitleTracks: subtitleTracks } : {}),
        ...(probed.audioTracks.length > 0 ? { sourceAudioTracks: probed.audioTracks } : {}),
      });
    }
    return output.length > 0 ? output : null;
  },
  async isEnabled() {
    return true;
  },
  async getStatus() {
    return { enabled: true, healthy: true };
  },
};
