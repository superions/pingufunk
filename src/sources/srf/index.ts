import { HttpRequestBudget } from "@/lib/fetch-retry";
import { getStreamHeight, withStreamQuality, srfUrnFromUrl } from "@/lib/stream-url";
import { getCredentialSetting, getMinDurationSeconds, getSetting } from "@/lib/settings";
import { sourceEpoch, sourceInstant, type SourceAvailability } from "@/lib/content-dates";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { classifyLanguageEdition } from "@/lib/language-editions";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { describeError, logger } from "@/lib/logger";
import { getStoredEnrichment } from "../enrichment-store";
import {
  searchVideos,
  getLatestVideos,
  getMediaComposition,
  getBestStreamUrl,
  checkApiStatus,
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
} from "../types";
import {
  BLOCKING_REASONS,
  extractDirectSubtitles,
  fetchPublicSrfComposition,
  hasOnlyDrmResources,
  hasSrfHlsHint,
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
  limit?: number;
  type?: "all" | "movie" | "series";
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
  return {
    id: item.urn,
    channel: "SRF",
    topic: item.show?.title || item.title,
    title: item.title,
    description: item.description || "",
    duration: durationSec,
    size: 0,
    filmlisteTimestamp: timestamp,
    ...(broadcastEpoch !== null ? { contentDates: { broadcastAt: broadcastEpoch } } : {}),
    url_website: `https://www.srf.ch/play/tv/redirect/detail/${item.id}`,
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

/** Search SRF Play via official SRG-SSR API and map directly to ApiResultItem. */
export async function searchSrfItems(query: SrfSearchQuery): Promise<ApiResultItem[]> {
  if (!(await isSrfEnabled())) return [];
  const limit = query.limit || 50;
  const searchQuery = query.query.trim();
  if (searchQuery && searchQuery.length < 2) return [];

  const minDurationSec = await getMinDurationSeconds();
  const minDurationMs = minDurationSec * 1000;
  const raw = searchQuery
    ? await searchVideos(searchQuery, "SRF", limit, {
        requestBudget: query.requestBudget,
        deadlineAt: query.deadlineAt,
      })
    : await getLatestVideos("SRF", limit, {
        requestBudget: query.requestBudget,
        deadlineAt: query.deadlineAt,
      });

  return raw.filter((item) => (item.duration || 0) >= minDurationMs).map(srfItemToApiResult);
}

export const srfSource: SourceModule = {
  id: "srf",
  displayName: "SRF",
  name: "SRF Play (CH)",
  description: "Schweizer Radio und Fernsehen über öffentliches il.srgssr.ch & SRG-SSR API (HLS)",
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
  canaryChannels: ["srf"],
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
    const drmOnly = hasOnlyDrmResources(chapter);
    if ((blockReason && BLOCKING_REASONS.has(blockReason)) || isExpired || drmOnly) {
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
        status: "unavailable",
      };
    }

    const defaultBuLanguage = urn.startsWith("urn:srf:")
      ? "de"
      : urn.startsWith("urn:rts:")
        ? "fr"
        : urn.startsWith("urn:rsi:")
          ? "it"
          : urn.startsWith("urn:rtr:")
            ? "rm"
            : null;
    const hlsUrl = pickBestPublicHlsUrl(chapter) ?? itemUrls.find(isHlsPlaylistUrl) ?? null;
    let hlsFacts: SrfHlsInspection | null = null;
    if (hlsUrl) {
      try {
        hlsFacts = await inspectSrfHls(hlsUrl, budget, ctx.signal, undefined, defaultBuLanguage);
      } catch (error) {
        logger.warn("SRF", "HLS master manifest inspection failed; keeping composition facts", {
          ...describeError(error),
        });
      }
    }

    const directSubtitles = extractDirectSubtitles(chapter, item).map((track) => {
      const iso1 = normalizeSrfIso1(track.language);
      if (iso1 && hlsFacts?.hohSubtitleLanguages.has(iso1)) {
        return { ...track, hearingImpaired: true };
      }
      return track;
    });
    const subtitleTracks = [...directSubtitles];
    const seenSubKeys = new Set(
      directSubtitles.map((t) => `${t.language}:${Boolean(t.hearingImpaired)}:${Boolean(t.forced)}`)
    );
    for (const hlsSub of hlsFacts?.subtitleTracks ?? []) {
      const key = `${hlsSub.language}:${Boolean(hlsSub.hearingImpaired)}:${Boolean(hlsSub.forced)}`;
      if (seenSubKeys.has(key)) continue;
      seenSubKeys.add(key);
      subtitleTracks.push(hlsSub);
      if (subtitleTracks.length >= 6) break;
    }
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
    const audioLanguage = hlsFacts?.hasExplicitAudio
      ? hlsFacts.audioLanguage
      : (item.audioLanguage ?? (titleEdition.originalVersion ? null : defaultBuLanguage));
    const originalVersion = hlsFacts?.hasExplicitAudio
      ? hlsFacts.originalVersion
      : Boolean(
          titleEdition.originalVersion ||
          (!audioDescription &&
            !signLanguage &&
            audioLanguage !== null &&
            !isGermanLanguageCode(audioLanguage))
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

    return {
      sourceModule: "srf",
      audioLanguage,
      ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
      ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
      ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
      ...(hlsFacts?.audioTracks.length ? { audioTracks: hlsFacts.audioTracks } : {}),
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
    if (!urn) {
      // Direct Filmliste SRF/RTS/RSI/RTR `.m3u8` URLs also need master inspection so
      // `.GERMAN.DL.` releases actually resolve and mux `secondaryAudio` + HLS subtitles.
      const hashHeight = getStreamHeight(url);
      const cleanUrl = hashHeight !== undefined ? url.split("#")[0] : url;
      if (!isHlsPlaylistUrl(cleanUrl)) return null;
      if (!(await isSrfPublicEnrichmentEnabled())) return null;
      const stored = await getStoredEnrichment(cleanUrl);
      if (stored && (stored.sourceModule !== "srf" || stored.status === "unavailable")) return null;
      if (!stored && !hasSrfHlsHint(cleanUrl)) return null;
      const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
      const inspected = await inspectSrfHls(
        cleanUrl,
        budget,
        ctx.signal,
        ctx.maxHeight ?? hashHeight
      );
      if (!inspected?.videoUrl) return null;
      return {
        videoUrl: inspected.videoUrl,
        ...(inspected.audioUrl ? { audioUrl: inspected.audioUrl } : {}),
        ...(inspected.secondaryAudio ? { secondaryAudio: inspected.secondaryAudio } : {}),
        ...(inspected.subtitleTracks.length > 0
          ? { subtitleTracks: inspected.subtitleTracks }
          : {}),
        ...(inspected.audioLanguage ? { language: inspected.audioLanguage } : {}),
        ...(inspected.width !== null ? { width: inspected.width } : {}),
        ...(inspected.height !== null ? { height: inspected.height } : {}),
        originalVersion: inspected.originalVersion,
        clearSpeech: inspected.clearSpeech,
      };
    }
    if (!(await isSrfPublicEnrichmentEnabled())) return null;

    const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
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
      const resolved = pickBestPublicHlsUrl(chapter);
      if (!resolved) return null;
      const effectiveHeight = ctx.maxHeight ?? getStreamHeight(url);
      try {
        const inspected = await inspectSrfHls(resolved, budget, ctx.signal, effectiveHeight);
        if (inspected?.videoUrl) {
          return {
            videoUrl: inspected.videoUrl,
            ...(inspected.audioUrl ? { audioUrl: inspected.audioUrl } : {}),
            ...(inspected.secondaryAudio ? { secondaryAudio: inspected.secondaryAudio } : {}),
            ...(inspected.subtitleTracks.length > 0
              ? { subtitleTracks: inspected.subtitleTracks }
              : {}),
            ...(inspected.audioLanguage ? { language: inspected.audioLanguage } : {}),
            ...(inspected.width !== null ? { width: inspected.width } : {}),
            ...(inspected.height !== null ? { height: inspected.height } : {}),
            originalVersion: inspected.originalVersion,
            clearSpeech: inspected.clearSpeech,
          };
        }
      } catch {
        /* Master manifest inspection is best-effort; fall back to the master playlist URL. */
      }
      return { videoUrl: resolved };
    }

    if (!(await isSrfEnabled())) return null;
    const composition = await getMediaComposition(urn, {
      requestBudget: budget,
      signal: ctx.signal,
    });
    if (!composition) return null;
    const effectiveHeight = ctx.maxHeight ?? getStreamHeight(url);
    const preferredQuality =
      effectiveHeight !== undefined && effectiveHeight <= 480
        ? "low"
        : effectiveHeight !== undefined && effectiveHeight <= 720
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
