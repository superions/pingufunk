import { sourceEpoch, sourceInstant, type SourceAvailability } from "@/lib/content-dates";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { classifyLanguageEdition, stableUrlIdentity } from "@/lib/language-editions";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { describeError, logger } from "@/lib/logger";
import { getCredentialSetting, getMinDurationSeconds, getSetting } from "@/lib/settings";
import { getStreamHeight, srfUrnFromUrl, withStreamQuality } from "@/lib/stream-url";
import {
  checkApiStatus,
  getBestStreamUrl,
  getLatestVideos,
  getMediaComposition,
  searchVideos,
  type SrgssrBusinessUnit,
  type SrgssrMediaItem,
} from "@/sources/srf/client";
import type { ApiResultItem } from "@/types";
import type { RequestBudgetLike } from "@/types/budget";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  type ResolvedStream,
  type SourceEnrichmentContext,
  type SourceFacts,
  type SourceModule,
  type SourceSubtitleTrack,
} from "../types";
import {
  BLOCKING_REASONS,
  extractDirectSubtitles,
  fetchPublicSrfComposition,
  hasOnlyDrmResources,
  inspectSrfHls,
  isHlsPlaylistUrl,
  normalizeSrfIso1,
  pickBestPublicHlsUrl,
  srfUrnFromReference,
  srfUrnFromWebsite,
  type SrfHlsInspection,
} from "./public-il";

export { srfUrnFromWebsite };

interface SrfSearchQuery {
  requestBudget?: RequestBudgetLike;
  deadlineAt?: number;
  query: string;
  /** Optional additional search clauses executed & deduplicated by URN. */
  queries?: string[];
  limit?: number;
  offset?: number;
  businessUnit?: SrgssrBusinessUnit;
  type?: "all" | "movie" | "series";
}

function defaultLanguageForUrn(urn: string): string | null {
  if (urn.startsWith("urn:srf:")) return "de";
  if (urn.startsWith("urn:rts:")) return "fr";
  if (urn.startsWith("urn:rsi:")) return "it";
  if (urn.startsWith("urn:rtr:")) return "rm";
  return null;
}

function extractSrfUrn(item: ApiResultItem): string | null {
  for (const url of [item.url_video_hd, item.url_video, item.url_video_low]) {
    if (!url) continue;
    const fromSlot = srfUrnFromUrl(url) ?? srfUrnFromReference(url);
    if (fromSlot) return fromSlot;
  }
  return srfUrnFromUrl(item.url_website) ?? srfUrnFromWebsite(item.url_website);
}

function srfItemToApiResult(item: SrgssrMediaItem): ApiResultItem {
  const durationSec = Math.floor((item.duration || 0) / 1000);
  const broadcastEpoch = sourceEpoch(item.date);
  const timestamp = broadcastEpoch ?? Math.floor(Date.now() / 1000);
  const baseUrl = `srgssr:${item.urn}`;
  const vendor = item.vendor || "SRF";
  const hostByVendor: Record<SrgssrBusinessUnit, string> = {
    SRF: "www.srf.ch",
    RTS: "www.rts.ch",
    RSI: "www.rsi.ch",
    RTR: "www.rtr.ch",
    SWI: "www.srf.ch",
  };
  return {
    id: item.urn,
    channel: vendor,
    topic: item.show?.title || item.title,
    title: item.title,
    description: item.description || "",
    duration: durationSec,
    size: 0,
    filmlisteTimestamp: timestamp,
    ...(broadcastEpoch !== null ? { contentDates: { broadcastAt: broadcastEpoch } } : {}),
    url_website: `https://${hostByVendor[vendor]}/play/tv/redirect/detail/${item.id}`,
    url_video_hd: withStreamQuality(baseUrl, "high"),
    url_video: withStreamQuality(baseUrl, "standard"),
    url_video_low: withStreamQuality(baseUrl, "low"),
    sourceProviderId: "srf",
  };
}

/** Public il.srgssr.ch enrichment & stream resolution requires only provider.srf.enabled !== "false". */
async function isSrfPublicEnrichmentEnabled(): Promise<boolean> {
  return (await getSetting("provider.srf.enabled")) !== "false";
}

/** OAuth live search strictly requires provider.srf.enabled !== "false" AND SRG-SSR OAuth credentials. */
export async function isSrfEnabled(): Promise<boolean> {
  if (!(await isSrfPublicEnrichmentEnabled())) return false;
  const consumerKey = await getCredentialSetting("api.srgssr.consumerKey");
  const consumerSecret = await getCredentialSetting("api.srgssr.consumerSecret");
  return Boolean(consumerKey?.trim() && consumerSecret?.trim());
}

/** Search SRF/SRG-SSR Play via official API with multi-clause and pagination support. */
export async function searchSrfItems(query: SrfSearchQuery): Promise<ApiResultItem[]> {
  if (!(await isSrfEnabled())) return [];
  const limit = Math.max(1, Math.min(query.limit ?? 50, 300));
  const offset = Math.max(0, Math.trunc(query.offset ?? 0));
  const bu: SrgssrBusinessUnit = query.businessUnit ?? "SRF";

  const clauses = [...(query.queries ?? []), ...(query.query.trim() ? [query.query.trim()] : [])]
    .map((c) => c.trim())
    .filter((c) => c.length >= 2);
  const uniqueClauses = [...new Set(clauses)].slice(0, 4);

  if (query.query.trim().length > 0 && uniqueClauses.length === 0) return [];

  const minDurationSec = await getMinDurationSeconds();
  const minDurationMs = minDurationSec * 1000;
  const needed = limit + offset;

  let raw: SrgssrMediaItem[] = [];
  if (uniqueClauses.length === 0) {
    raw = await getLatestVideos(bu, needed, {
      requestBudget: query.requestBudget,
      deadlineAt: query.deadlineAt,
    });
  } else {
    const byUrn = new Map<string, SrgssrMediaItem>();
    for (const clause of uniqueClauses) {
      const results = await searchVideos(clause, bu, needed, {
        requestBudget: query.requestBudget,
        deadlineAt: query.deadlineAt,
      });
      for (const item of results) {
        if (!byUrn.has(item.urn)) byUrn.set(item.urn, item);
      }
      if (byUrn.size >= needed) break;
    }
    raw = [...byUrn.values()];
  }

  return raw
    .filter((item) => (item.duration || 0) >= minDurationMs)
    .slice(offset, offset + limit)
    .map(srfItemToApiResult);
}

function mergeSrfSubtitles(
  direct: SourceSubtitleTrack[],
  hls: SourceSubtitleTrack[]
): SourceSubtitleTrack[] {
  const seen = new Set<string>();
  const out: SourceSubtitleTrack[] = [];
  for (const track of [...direct, ...hls]) {
    const key = stableUrlIdentity(track.url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(track);
  }
  return out;
}

export const srfSource: SourceModule = {
  id: "srf",
  displayName: "SRF",
  name: "SRF Play (CH)",
  description: "SRG-SSR (SRF, RTS, RSI, RTR) über öffentliches il.srgssr.ch & SRG-SSR API (HLS)",
  supportsStreaming: true,
  enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
  enabledSettingKey: "provider.srf.enabled",
  providerCard: {
    id: "srf",
    name: "SRF Play (CH)",
    country: "CH",
    order: 20,
    capabilities: {
      supportsHls: true,
      supportsDirectDownload: false,
      requiresProxy: true,
      hasOfficialApi: true,
    },
  },
  canaryChannels: ["srf", "rts"],
  matches(item: ApiResultItem): boolean {
    if (item.sourceProviderId === "srf" || /^(?:SRF|RTS|RSI|RTR)\b/i.test(item.channel)) {
      return true;
    }
    return extractSrfUrn(item) !== null;
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    if (!this.matches(item)) return null;
    if (!(await isSrfPublicEnrichmentEnabled())) return null;

    const urn = extractSrfUrn(item);
    if (!urn) {
      if (!item.audioLanguage) return null;
      return {
        sourceModule: "srf",
        audioLanguage: item.audioLanguage,
        originalVersion: item.originalVersion ?? false,
        audioDescription: item.audioDescription ?? false,
        signLanguage: item.signLanguage ?? false,
        clearSpeech: item.clearSpeech ?? false,
        status: "ok",
      };
    }

    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
    const composition = await fetchPublicSrfComposition(urn, budget, ctx.signal);
    if (!composition) return null;

    const chapter =
      composition.chapterList.find((entry) => entry.urn === composition.chapterUrn) ??
      composition.chapterList[0];
    if (!chapter) return null;

    const validFromEpoch = sourceInstant(chapter.validFrom);
    const validToEpoch = sourceInstant(chapter.validTo);
    const availableUntil = validToEpoch !== null ? new Date(validToEpoch * 1000) : null;
    const itemUrls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    const allUrls = [...new Set([...itemUrls, ...chapter.resourceList.map((r) => r.url)])].filter(
      Boolean
    );
    const sourceAvailability: SourceAvailability | undefined =
      (validFromEpoch !== null || validToEpoch !== null) && allUrls.length > 0
        ? {
            state: "declared_rights",
            provenance: "srf_il",
            checkedAt: Date.now() / 1000,
            beginsAt: validFromEpoch,
            endsAt: validToEpoch,
            urls: allUrls.slice(0, 200),
          }
        : undefined;

    const blockReason = chapter.blockReason?.trim().toUpperCase() ?? null;
    const isExpired = validToEpoch !== null && validToEpoch <= Date.now() / 1000;
    const isDrmOnly = hasOnlyDrmResources(chapter);
    if ((blockReason && BLOCKING_REASONS.has(blockReason)) || isExpired || isDrmOnly) {
      recordDecision("availability", "rights_expired", "unavailable");
      return {
        sourceModule: "srf",
        audioLanguage: null,
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        availableUntil,
        ...(sourceAvailability ? { sourceAvailability } : {}),
        ...(isDrmOnly ? { extraJson: JSON.stringify({ unavailableReason: "drm" }) } : {}),
        status: "unavailable",
      };
    }

    const unitDefaultLang = defaultLanguageForUrn(urn) ?? "de";
    const hlsUrl = pickBestPublicHlsUrl(chapter) ?? itemUrls.find(isHlsPlaylistUrl) ?? null;
    let hlsFacts: SrfHlsInspection | null = null;
    if (hlsUrl) {
      try {
        hlsFacts = await inspectSrfHls(hlsUrl, budget, ctx.signal, undefined, unitDefaultLang);
      } catch (error) {
        logger.warn("SRF", "HLS master manifest inspection failed; keeping composition facts", {
          ...describeError(error),
        });
      }
    }

    const subtitleTracks = extractDirectSubtitles(chapter, item, unitDefaultLang).map((track) => {
      const iso1 = normalizeSrfIso1(track.language);
      if (iso1 && hlsFacts?.hohSubtitleLanguages.has(iso1)) {
        return { ...track, hearingImpaired: true };
      }
      return track;
    });
    const subtitleLanguageSet = new Set<string>();
    for (const track of subtitleTracks) {
      const iso1 = normalizeSrfIso1(track.language);
      if (iso1) subtitleLanguageSet.add(iso1);
    }
    for (const code of hlsFacts?.subtitleLanguages ?? []) {
      subtitleLanguageSet.add(code);
    }
    const subtitleLanguages = [...subtitleLanguageSet];

    const titleEdition = classifyLanguageEdition(item);
    const signLanguage = Boolean(hlsFacts?.signLanguage || titleEdition.signLanguage);
    const audioDescription = Boolean(hlsFacts?.audioDescription || titleEdition.audioDescription);
    const clearSpeech = Boolean(hlsFacts?.clearSpeech || titleEdition.clearSpeech);
    const inferredLang = defaultLanguageForUrn(urn);
    const audioLanguage = hlsFacts?.hasExplicitAudio
      ? hlsFacts.audioLanguage
      : (item.audioLanguage ?? (titleEdition.originalVersion ? null : inferredLang));
    const originalVersion = hlsFacts?.hasExplicitAudio
      ? hlsFacts.originalVersion
      : Boolean(
          titleEdition.originalVersion ||
          (audioLanguage !== null && !isGermanLanguageCode(audioLanguage))
        );

    const primaryUrl = itemUrls[0] ?? hlsUrl ?? "";
    const videoDimensions =
      hlsFacts?.width && hlsFacts?.height && primaryUrl
        ? [{ url: primaryUrl, width: hlsFacts.width, height: hlsFacts.height }]
        : undefined;

    const extraPayload: Record<string, unknown> = {};
    if (hlsFacts?.bandwidthBps && hlsFacts.bandwidthBps > 0) {
      extraPayload.bandwidthBps = hlsFacts.bandwidthBps;
    }
    if (subtitleTracks.length > 0) extraPayload.subtitleTracks = subtitleTracks;
    if (hlsFacts?.audioTracks.length) extraPayload.audioTracks = hlsFacts.audioTracks;
    if (hlsFacts?.mediaCodecs) extraPayload.mediaCodecs = hlsFacts.mediaCodecs;

    return {
      sourceModule: "srf",
      audioLanguage,
      ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
      ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
      ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
      ...(hlsFacts?.audioTracks.length ? { audioTracks: hlsFacts.audioTracks } : {}),
      ...(hlsFacts?.mediaCodecs ? { mediaCodecs: hlsFacts.mediaCodecs } : {}),
      originalVersion,
      audioDescription,
      signLanguage,
      clearSpeech,
      width: hlsFacts?.width ?? null,
      height: hlsFacts?.height ?? null,
      ...(videoDimensions ? { videoDimensions } : {}),
      availableUntil,
      ...(sourceAvailability ? { sourceAvailability } : {}),
      ...(Object.keys(extraPayload).length > 0 ? { extraJson: JSON.stringify(extraPayload) } : {}),
      status: "ok",
    };
  },
  async resolveStream(url, ctx): Promise<ResolvedStream | null> {
    const urn = srfUrnFromUrl(url) ?? srfUrnFromReference(url);
    if (!urn) return null;
    if (!(await isSrfPublicEnrichmentEnabled())) return null;

    const effectiveMaxHeight = ctx.maxHeight ?? getStreamHeight(url);
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
    const publicComp = await fetchPublicSrfComposition(urn, budget, ctx.signal);
    if (publicComp) {
      const chapter =
        publicComp.chapterList.find((entry) => entry.urn === publicComp.chapterUrn) ??
        publicComp.chapterList[0];
      if (!chapter) return null;
      const blockReason = chapter.blockReason?.trim().toUpperCase() ?? null;
      const validToEpoch = sourceInstant(chapter.validTo);
      if (
        (blockReason && BLOCKING_REASONS.has(blockReason)) ||
        (validToEpoch !== null && validToEpoch <= Date.now() / 1000) ||
        hasOnlyDrmResources(chapter)
      ) {
        return null;
      }
      const masterUrl = pickBestPublicHlsUrl(chapter);
      if (!masterUrl) return null;

      const unitDefaultLang = defaultLanguageForUrn(urn) ?? "de";
      const directSubtitles = extractDirectSubtitles(chapter, undefined, unitDefaultLang);
      let inspected: SrfHlsInspection | null = null;
      try {
        inspected = await inspectSrfHls(
          masterUrl,
          budget,
          ctx.signal,
          effectiveMaxHeight,
          unitDefaultLang
        );
      } catch {
        inspected = null;
      }
      if (inspected?.videoUrl) {
        const subtitleTracks = mergeSrfSubtitles(directSubtitles, inspected.subtitleTracks);
        return {
          videoUrl: inspected.videoUrl,
          ...(inspected.audioUrl ? { audioUrl: inspected.audioUrl } : {}),
          ...(inspected.audioLanguage ? { language: inspected.audioLanguage } : {}),
          ...(inspected.width !== null ? { width: inspected.width } : {}),
          ...(inspected.height !== null ? { height: inspected.height } : {}),
          originalVersion: inspected.originalVersion,
          clearSpeech: inspected.clearSpeech,
          ...(inspected.secondaryAudio ? { secondaryAudio: inspected.secondaryAudio } : {}),
          ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
        };
      }
      return {
        videoUrl: masterUrl,
        ...(directSubtitles.length > 0 ? { subtitleTracks: directSubtitles } : {}),
      };
    }

    if (!(await isSrfEnabled())) return null;
    const composition = await getMediaComposition(urn, {
      requestBudget: budget,
      signal: ctx.signal,
    });
    if (!composition) return null;
    const preferredQuality =
      effectiveMaxHeight !== undefined && effectiveMaxHeight <= 480
        ? "low"
        : effectiveMaxHeight !== undefined && effectiveMaxHeight <= 720
          ? "standard"
          : "high";
    const resolved = getBestStreamUrl(composition, preferredQuality);
    return resolved ? { videoUrl: resolved } : null;
  },
  isEnabled: isSrfPublicEnrichmentEnabled,
  async getStatus() {
    const publicEnabled = await isSrfPublicEnrichmentEnabled();
    if (!publicEnabled) return { enabled: false, healthy: true, message: "Disabled" };
    const oauthEnabled = await isSrfEnabled();
    if (!oauthEnabled) {
      return {
        enabled: true,
        healthy: true,
        message: "Public il.srgssr.ch enrichment active; OAuth live search not configured",
      };
    }
    const status = await checkApiStatus();
    return {
      enabled: true,
      healthy: status.working,
      message: status.error ?? "Public enrichment and OAuth live search active",
    };
  },
};
