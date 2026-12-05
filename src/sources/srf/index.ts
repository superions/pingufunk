import { withStreamQuality, srfUrnFromUrl } from "@/lib/stream-url";
import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { sourceEpoch } from "@/lib/content-dates";
import {
  searchVideos,
  getLatestVideos,
  getMediaComposition,
  getBestStreamUrl,
  checkApiStatus,
  clearTokenCache,
  type SrgssrMediaItem,
} from "@/services/srgssr-api";
import type { ApiResultItem } from "@/types";
import type { ProviderSearchQuery } from "@/types/provider";
import type { ResolvedStream, SourceEnrichmentContext, SourceFacts, SourceModule } from "../types";

export { clearTokenCache };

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

export async function isSrfEnabled(): Promise<boolean> {
  if ((await getSetting("provider.srf.enabled")) === "false") return false;
  const consumerKey = await getSetting("api.srgssr.consumerKey");
  const consumerSecret = await getSetting("api.srgssr.consumerSecret");
  return Boolean(consumerKey?.trim() && consumerSecret?.trim());
}

/** Search SRF Play via official SRG-SSR API and map directly to ApiResultItem. */
export async function searchSrfItems(query: ProviderSearchQuery): Promise<ApiResultItem[]> {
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
  name: "SRF Play (CH)",
  description: "Schweizer Radio und Fernsehen über SRG-SSR API (HLS)",
  supportsStreaming: true,
  matches(item: ApiResultItem): boolean {
    if (item.sourceProviderId === "srf" || /^SRF\b/i.test(item.channel)) return true;
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    return urls.some((url) => srfUrnFromUrl(url) !== null);
  },
  async enrich(item: ApiResultItem): Promise<SourceFacts | null> {
    if (!this.matches(item)) return null;
    // Only persist explicit SRF metadata; return null for progressive MP4s or unenriched
    // srgssr: URNs so enrichSourceAudio can fall back to generic MP4 header probing instead
    // of caching an empty status="ok" row.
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
  },
  async resolveStream(url: string, _ctx: SourceEnrichmentContext): Promise<ResolvedStream | null> {
    const urn = srfUrnFromUrl(url);
    if (!urn) return null;
    const composition = await getMediaComposition(urn);
    if (!composition) return null;
    const resolved = getBestStreamUrl(composition);
    return resolved ? { videoUrl: resolved } : null;
  },
  isEnabled: isSrfEnabled,
  async getStatus() {
    const enabled = await isSrfEnabled();
    if (!enabled) return { enabled: false, healthy: true, message: "Not configured or disabled" };
    const status = await checkApiStatus();
    return { enabled: true, healthy: status.working, message: status.error };
  },
};
