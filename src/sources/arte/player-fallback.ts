import { readBoundedProviderJson } from "@/lib/bounded-provider-json";
import { sourceInstant, type SourceAvailability } from "@/lib/content-dates";
import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { stableUrlIdentity } from "@/lib/language-editions";
import { normalizeLanguageIso639_1 } from "@/lib/languages";
import { isProbeableMp4, probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import type { ApiResultItem } from "@/types";
import { mediaSourceIdentity } from "../enrichment-store";
import {
  inferDirectSubtitleFormat,
  type SourceEnrichmentContext,
  type SourceFacts,
  type SourceMediaCodecs,
  type SourceSubtitleTrack,
} from "../types";
import {
  arteLocaleFromWebsite,
  isArteProgressiveUrl,
  parseArteProgressiveEdition,
  parseArteVersion,
} from "./hls";
import { artePlayerSchema as playerSchema, fetchArteRightsAvailability } from "./player";

export const ARTE_SLOTS = ["url_video_hd", "url_video", "url_video_low"] as const;
export type ArteSlot = (typeof ARTE_SLOTS)[number];

function isSafeDirectSubtitleUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !isPrivateOrLoopbackHostname(url.hostname) &&
      !/\.m3u8$/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export function extractDirectArteSubtitle(
  item: ApiResultItem,
  hohLanguages: string[] = []
): SourceSubtitleTrack[] {
  const url = item.url_subtitle?.trim();
  if (!url || !isSafeDirectSubtitleUrl(url)) return [];
  const hearingImpaired = hohLanguages.includes("de");
  return [
    {
      url,
      language: "deu",
      format: inferDirectSubtitleFormat(url),
      ...(hearingImpaired ? { hearingImpaired: true } : {}),
    },
  ];
}

export function mergeArteSubtitleTracks(
  directTracks: SourceSubtitleTrack[],
  hlsTracks: SourceSubtitleTrack[]
): SourceSubtitleTrack[] {
  const seen = new Set<string>();
  const out: SourceSubtitleTrack[] = [];
  for (const track of [...directTracks, ...hlsTracks]) {
    const key = stableUrlIdentity(track.url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(track);
  }
  return out;
}

export function mergeSubtitleLanguages(
  declared: string[],
  tracks: SourceSubtitleTrack[],
  extraSingle?: string | null
): string[] {
  const set = new Set<string>();
  for (const lang of declared) {
    const iso1 = normalizeLanguageIso639_1(lang);
    if (iso1 && iso1 !== "und" && iso1 !== "multi") set.add(iso1);
  }
  for (const track of tracks) {
    const iso1 = normalizeLanguageIso639_1(track.language);
    if (iso1 && iso1 !== "und" && iso1 !== "multi") set.add(iso1);
  }
  if (extraSingle) {
    const iso1 = normalizeLanguageIso639_1(extraSingle);
    if (iso1 && iso1 !== "und" && iso1 !== "multi") set.add(iso1);
  }
  return [...set];
}

function unavailableArteFacts(): SourceFacts {
  return {
    sourceModule: "arte",
    audioLanguage: null,
    originalVersion: false,
    audioDescription: false,
    signLanguage: false,
    clearSpeech: false,
    status: "unavailable",
  };
}

/** Split multi-slot filename-coded progressive ARTE MP4s into per-slot items with rights & MP4 probing. */
export async function enrichMultiSlotProgressiveArte(
  item: ApiResultItem,
  id: string | null,
  activeSlots: readonly ArteSlot[],
  ctx: SourceEnrichmentContext
): Promise<ApiResultItem[] | null> {
  const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
  const locale = arteLocaleFromWebsite(item.url_website);
  const urls = activeSlots.map((slot) => item[slot]);
  const rights = id
    ? await fetchArteRightsAvailability(id, urls, budget, ctx.signal, locale)
    : null;
  if (rights?.geoblocked) return [];

  const directSubtitles = extractDirectArteSubtitle(item);
  const output: ApiResultItem[] = [];

  for (const slot of activeSlots) {
    const url = item[slot];
    if (!isArteProgressiveUrl(url)) continue;
    const edition = parseArteProgressiveEdition(url, id ?? undefined);
    if (!edition || (!edition.audioLanguage && !edition.originalVersion)) continue;

    let dim: { width: number; height: number } | null = null;
    let mediaCodecs: SourceMediaCodecs | undefined;
    if (isProbeableMp4(url) && !ctx.signal?.aborted && budget.remainingAttempts > 0) {
      try {
        const probed = await probeMp4MediaFacts(url, budget, true, undefined, ctx.signal);
        dim = probed.videoDimensions;
        mediaCodecs = probed.mediaCodecs;
      } catch {
        /* Keep filename-derived edition even when range probe fails. */
      }
    }

    const subtitleLanguages = mergeSubtitleLanguages([], directSubtitles, edition.subtitleLanguage);
    output.push({
      ...item,
      url_video_hd: slot === "url_video_hd" ? url : "",
      url_video: slot === "url_video" ? url : "",
      url_video_low: slot === "url_video_low" ? url : "",
      ...(edition.audioLanguage ? { audioLanguage: edition.audioLanguage } : {}),
      ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
      ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
      ...(directSubtitles.length > 0 ? { sourceSubtitleTracks: directSubtitles } : {}),
      originalVersion: edition.originalVersion,
      ...(edition.audioDescription ? { audioDescription: true } : {}),
      ...(edition.signLanguage ? { signLanguage: true } : {}),
      ...(dim ? { sourceVideoDimensions: [{ url, ...dim }] } : {}),
      ...(mediaCodecs ? { sourceMediaCodecs: mediaCodecs } : {}),
      ...(rights?.sourceAvailability?.state === "declared_rights"
        ? { sourceAvailability: { ...rights.sourceAvailability, urls: [url] } }
        : rights?.sourceAvailability
          ? { sourceAvailability: rights.sourceAvailability }
          : {}),
      ...(id ? { verifiedProviderItemId: { sourceModule: "arte", id } } : {}),
      ...(edition.audioLanguage === "de" && !edition.audioDescription && !edition.signLanguage && id
        ? {
            sourceAudioEvidence: {
              provider: "arte_hbbtv" as const,
              videoId: id,
              language: "de" as const,
              mediaIdentity: mediaSourceIdentity(url),
            },
          }
        : {}),
    });
  }

  return output.length > 0 ? output : null;
}

/** Fallback ARTE Player v2 enrichment (`enrich`): reports 404/410 & `geoblocking.restrictedArea` as `unavailable`. */
export async function enrichArteViaPlayerV2(
  item: ApiResultItem,
  id: string,
  urls: readonly string[],
  ctx: SourceEnrichmentContext
): Promise<SourceFacts | null> {
  const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
  const locale = arteLocaleFromWebsite(item.url_website);
  const response = await fetchWithRetry(
    `https://api.arte.tv/api/player/v2/config/${locale}/${id}`,
    { headers: { Accept: "application/json" }, ...(ctx.signal ? { signal: ctx.signal } : {}) },
    { requestBudget: budget, maxRetries: 0 }
  );
  if (response.status === 404 || response.status === 410) {
    void response.body?.cancel().catch(() => {});
    return unavailableArteFacts();
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`ARTE Player v2 returned HTTP ${response.status}`);
  }
  const parsed = playerSchema.safeParse(
    await readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024, ctx.signal)
  );
  if (!parsed.success) return null;
  const attrs = parsed.data.data.attributes;
  if (attrs.metadata.providerId !== id) return null;
  if (attrs.restriction?.geoblocking?.restrictedArea) return unavailableArteFacts();

  const endsAt = sourceInstant(attrs.rights?.end);
  if (endsAt !== null && endsAt <= Date.now() / 1000) return unavailableArteFacts();

  const matchedStream =
    attrs.streams.find((stream) =>
      urls.some((u) => stableUrlIdentity(u) === stableUrlIdentity(stream.url))
    ) ?? attrs.streams[0];
  if (!matchedStream) return null;
  const version = parseArteVersion(matchedStream.versions[0].eStat.ml5);
  if (!version || (!version.audioLanguage && !version.originalVersion)) return null;
  const directSubtitles = extractDirectArteSubtitle(item);
  const subtitleLanguages = mergeSubtitleLanguages([], directSubtitles, version.subtitleLanguage);
  const width = typeof matchedStream.width === "number" ? matchedStream.width : null;
  const height = typeof matchedStream.height === "number" ? matchedStream.height : null;
  return {
    sourceModule: "arte",
    audioLanguage: version.audioLanguage,
    ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
    ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
    ...(directSubtitles.length > 0 ? { subtitleTracks: directSubtitles } : {}),
    originalVersion: version.originalVersion,
    audioDescription: version.audioDescription,
    signLanguage: Boolean(version.signLanguage),
    clearSpeech: false,
    width,
    height,
    ...(width && height && urls[0] ? { videoDimensions: [{ url: urls[0], width, height }] } : {}),
    availableUntil: endsAt !== null ? new Date(endsAt * 1000) : null,
    verifiedProviderItemId: { sourceModule: "arte", id },
    status: "ok",
  };
}

/** Fallback ARTE Player v2 multi-slot splitting (`enrichRenditions`): 404/410 & geoblock -> `[]`. */
export async function enrichArteRenditionsViaPlayerV2(
  item: ApiResultItem,
  id: string,
  activeSlots: readonly ArteSlot[],
  ctx: SourceEnrichmentContext
): Promise<ApiResultItem[] | null> {
  const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
  const locale = arteLocaleFromWebsite(item.url_website);
  const response = await fetchWithRetry(
    `https://api.arte.tv/api/player/v2/config/${locale}/${id}`,
    { headers: { Accept: "application/json" }, ...(ctx.signal ? { signal: ctx.signal } : {}) },
    { requestBudget: budget, maxRetries: 0 }
  );
  if (response.status === 404 || response.status === 410) {
    void response.body?.cancel().catch(() => {});
    return [];
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`ARTE Player v2 returned HTTP ${response.status}`);
  }
  const parsed = playerSchema.safeParse(
    await readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024, ctx.signal)
  );
  if (!parsed.success) return null;
  const attrs = parsed.data.data.attributes;
  if (attrs.metadata.providerId !== id) return null;
  if (attrs.restriction?.geoblocking?.restrictedArea) return [];
  if (attrs.streams.length === 0) return null;

  const checkedAt = Date.now() / 1000;
  const beginsAt = sourceInstant(attrs.rights?.begin);
  const endsAt = sourceInstant(attrs.rights?.end);
  if (endsAt !== null && endsAt <= checkedAt) return [];

  const sourceAvailability: SourceAvailability =
    beginsAt === null && endsAt === null
      ? { state: "unknown" }
      : {
          state: "declared_rights",
          provenance: "arte_player",
          checkedAt,
          beginsAt,
          endsAt,
          urls: attrs.streams.map((s) => s.url),
        };

  const directSubtitles = extractDirectArteSubtitle(item);
  const output: ApiResultItem[] = [];
  for (const slot of activeSlots) {
    const url = item[slot];
    const matching = attrs.streams.filter(
      (stream) => stableUrlIdentity(stream.url) === stableUrlIdentity(url)
    );
    if (matching.length === 0) continue;

    const parsedVersions = matching
      .map((stream) => parseArteVersion(stream.versions[0].eStat.ml5))
      .filter((v): v is NonNullable<ReturnType<typeof parseArteVersion>> =>
        Boolean(v && (v.audioLanguage || v.originalVersion))
      );
    if (parsedVersions.length === 0) continue;
    const distinctLangs = new Set(parsedVersions.map((v) => v.audioLanguage ?? ""));
    if (distinctLangs.size !== 1) continue;
    const version = parsedVersions[0];

    const distinctDims = new Map<string, { width: number; height: number }>();
    for (const stream of matching) {
      if (
        typeof stream.width === "number" &&
        typeof stream.height === "number" &&
        Number.isFinite(stream.width) &&
        Number.isFinite(stream.height) &&
        stream.width > 0 &&
        stream.height > 0
      ) {
        distinctDims.set(`${stream.width}x${stream.height}`, {
          width: stream.width,
          height: stream.height,
        });
      }
    }
    const agreedDim = distinctDims.size === 1 ? [...distinctDims.values()][0] : undefined;
    const subtitleLanguages = mergeSubtitleLanguages([], directSubtitles, version.subtitleLanguage);

    output.push({
      ...item,
      url_video_hd: slot === "url_video_hd" ? url : "",
      url_video: slot === "url_video" ? url : "",
      url_video_low: slot === "url_video_low" ? url : "",
      ...(version.audioLanguage ? { audioLanguage: version.audioLanguage } : {}),
      ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
      ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
      ...(directSubtitles.length > 0 ? { sourceSubtitleTracks: directSubtitles } : {}),
      originalVersion: version.originalVersion,
      audioDescription: version.audioDescription,
      ...(version.signLanguage ? { signLanguage: true } : {}),
      verifiedProviderItemId: { sourceModule: "arte", id },
      sourceAvailability,
      ...(agreedDim ? { sourceVideoDimensions: [{ url, ...agreedDim }] } : {}),
      ...(version.audioLanguage === "de" && !version.audioDescription && !version.signLanguage
        ? {
            sourceAudioEvidence: {
              provider: "arte_hbbtv" as const,
              videoId: id,
              language: "de" as const,
              mediaIdentity: mediaSourceIdentity(url),
            },
          }
        : {}),
    });
  }
  return output.length > 0 ? output : null;
}
