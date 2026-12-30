import { readBoundedProviderText } from "@/lib/bounded-provider-json";
import { type SourceAvailability } from "@/lib/content-dates";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { classifyLanguageEdition } from "@/lib/language-editions";
import { describeError, logger } from "@/lib/logger";
import { isProbeableMp4, probeMp4MediaFacts, type Mp4MediaFacts } from "@/lib/mp4-audio-language";
import { getSetting } from "@/lib/settings";
import { getStreamHeight } from "@/lib/stream-url";
import type { ApiResultItem } from "@/types";
import { getStoredEnrichment } from "../enrichment-store";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  type ResolvedStream,
  type SourceEnrichmentContext,
  type SourceFacts,
  type SourceModule,
} from "../types";
import {
  extractDirectCatalogueSubtitle,
  extractOrfPageFacts,
  extractOrfVideoId,
  hasOrfHlsHint,
  inspectOrfHls,
  isAllowedOrfWebsiteUrl,
  isOrfHlsUrl,
  MAX_ORF_HTML_BYTES,
  normalizeOrfIso1,
  type OrfHlsInspection,
  type OrfPageFacts,
} from "./media";

export { extractOrfPageFacts, isAllowedOrfWebsiteUrl } from "./media";

async function isOrfEnabled(): Promise<boolean> {
  return (await getSetting("provider.orf.enabled")) === "true";
}

/**
 * Isolated salt-free ORF ON source module.
 * Stage 1: Public `on.orf.at` JSON-LD (`VideoObject.expires` & video-scoped DRM check, zero API salts).
 * Stage 2: Shared RFC-8216 HLS manifest inspection or bounded progressive ORF MP4 probing via `orf` proxy scope.
 * Stage 3: Graceful degradation to HLS/MP4 + Filmliste subtitles when HTML parsing fails.
 */
export const orfSource: SourceModule = {
  id: "orf",
  displayName: "ORF",
  name: "ORF ON (AT)",
  description: "Österreichischer Rundfunk über öffentliches on.orf.at JSON-LD, HLS & MP4-Probing",
  supportsStreaming: true,
  enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
  enabledSettingKey: "provider.orf.enabled",
  providerCard: {
    id: "orf",
    name: "ORF ON (AT)",
    country: "AT",
    order: 10,
    capabilities: {
      supportsHls: true,
      supportsDirectDownload: true,
      requiresProxy: true,
      hasOfficialApi: false,
    },
  },
  canaryChannels: ["orf"],

  matches(item: ApiResultItem): boolean {
    if (/^ORF\b/i.test(item.channel)) return true;
    return isAllowedOrfWebsiteUrl(item.url_website);
  },

  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    if (!this.matches(item)) return null;
    if (!(await isOrfEnabled())) return null;

    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    const targetVideoId = extractOrfVideoId(item.url_website);

    // Stage 1: Public on.orf.at JSON-LD routed via `orf` proxy scope
    let pageFacts: OrfPageFacts | null = null;
    if (isAllowedOrfWebsiteUrl(item.url_website)) {
      try {
        const response = await fetchWithRetry(
          item.url_website,
          {
            redirect: "error",
            headers: { Accept: "text/html" },
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          },
          { requestBudget: budget, maxRetries: 0, proxyScope: "orf" }
        );
        if (response.ok) {
          const html = await readBoundedProviderText(
            response,
            budget.deadlineAt,
            MAX_ORF_HTML_BYTES,
            ctx.signal
          );
          pageFacts = extractOrfPageFacts(html, targetVideoId);
        } else {
          void response.body?.cancel().catch(() => {});
        }
      } catch (error) {
        logger.warn("ORF", "Stage-1 on.orf.at JSON-LD fetch failed; degrading to HLS/MP4", {
          ...describeError(error),
        });
      }
    }

    const availableUntil =
      pageFacts?.expiresEpoch !== null && pageFacts?.expiresEpoch !== undefined
        ? new Date(pageFacts.expiresEpoch * 1000)
        : null;
    const sourceAvailability: SourceAvailability | undefined =
      pageFacts?.expiresEpoch !== null && pageFacts?.expiresEpoch !== undefined && urls.length > 0
        ? {
            state: "declared_rights",
            provenance: "orf_on",
            checkedAt: Date.now() / 1000,
            beginsAt: null,
            endsAt: pageFacts.expiresEpoch,
            urls: [...new Set(urls)],
          }
        : undefined;

    const isExpired =
      pageFacts?.expiresEpoch !== null &&
      pageFacts?.expiresEpoch !== undefined &&
      pageFacts.expiresEpoch <= Date.now() / 1000;
    if (pageFacts?.drmProtected || isExpired) {
      recordDecision("availability", "rights_expired", "unavailable");
      return {
        sourceModule: "orf",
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

    // Stage 2: HLS manifest inspection (handles AT geoblock HTTP 403 fail-closed) or progressive MP4 probe
    const hlsUrl = urls.find(isOrfHlsUrl) ?? null;
    let hlsFacts: OrfHlsInspection | null = null;
    if (hlsUrl) {
      try {
        hlsFacts = await inspectOrfHls(hlsUrl, budget, ctx.signal);
      } catch (error) {
        logger.warn("ORF", "Stage-2 ORF HLS inspection failed", {
          ...describeError(error),
        });
      }
    }

    if (hlsFacts?.geoblocked) {
      recordDecision("availability", "rights_expired", "unavailable");
      return {
        sourceModule: "orf",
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

    const mp4Url = !hlsUrl ? (urls.find((u) => isProbeableMp4(u)) ?? null) : null;
    let mp4Facts: Mp4MediaFacts | null = null;
    if (mp4Url && !ctx.signal?.aborted && budget.remainingAttempts > 0) {
      try {
        mp4Facts = await probeMp4MediaFacts(
          mp4Url,
          budget,
          true,
          undefined,
          ctx.signal,
          undefined,
          "orf"
        );
      } catch (error) {
        logger.warn("ORF", "Stage-2 progressive ORF MP4 probe failed", {
          ...describeError(error),
        });
      }
    }

    const subtitleTracks = extractDirectCatalogueSubtitle(
      item,
      hlsFacts?.hohSubtitleLanguages ?? new Set()
    );
    const subtitleLanguageSet = new Set<string>(hlsFacts?.subtitleLanguages ?? []);
    for (const track of subtitleTracks) {
      const iso1 = normalizeOrfIso1(track.language);
      if (iso1) subtitleLanguageSet.add(iso1);
    }
    const subtitleLanguages = [...subtitleLanguageSet];

    const hasMp4Signal = Boolean(mp4Facts?.audioLanguage || mp4Facts?.videoDimensions);
    const hasSignal =
      pageFacts?.expiresEpoch !== null && pageFacts?.expiresEpoch !== undefined
        ? true
        : Boolean(hlsFacts || hasMp4Signal || subtitleTracks.length > 0);
    if (!hasSignal) return null;

    const titleEdition = classifyLanguageEdition(item);
    const signLanguage = Boolean(hlsFacts?.signLanguage || titleEdition.signLanguage);
    const audioDescription = Boolean(hlsFacts?.audioDescription || titleEdition.audioDescription);
    const clearSpeech = Boolean(hlsFacts?.clearSpeech || titleEdition.clearSpeech);
    const originalVersion = hlsFacts?.hasExplicitAudio
      ? hlsFacts.originalVersion
      : titleEdition.originalVersion;
    const audioLanguage = hlsFacts?.hasExplicitAudio
      ? hlsFacts.audioLanguage
      : (mp4Facts?.audioLanguage ?? item.audioLanguage ?? (originalVersion ? null : "de"));

    const primaryUrl = urls[0] ?? "";
    const width = hlsFacts?.width ?? mp4Facts?.videoDimensions?.width ?? null;
    const height = hlsFacts?.height ?? mp4Facts?.videoDimensions?.height ?? null;
    const videoDimensions =
      width && height && primaryUrl ? [{ url: primaryUrl, width, height }] : undefined;
    const mediaCodecs = hlsFacts?.mediaCodecs ?? mp4Facts?.mediaCodecs;

    const extraPayload: Record<string, unknown> = {};
    if (hlsFacts?.bandwidthBps && hlsFacts.bandwidthBps > 0) {
      extraPayload.bandwidthBps = hlsFacts.bandwidthBps;
    }
    if (subtitleTracks.length > 0) extraPayload.subtitleTracks = subtitleTracks;
    if (hlsFacts?.audioTracks.length) extraPayload.audioTracks = hlsFacts.audioTracks;
    if (mediaCodecs) extraPayload.mediaCodecs = mediaCodecs;

    return {
      sourceModule: "orf",
      audioLanguage,
      ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
      ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
      ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
      ...(hlsFacts?.audioTracks.length ? { audioTracks: hlsFacts.audioTracks } : {}),
      ...(mediaCodecs ? { mediaCodecs } : {}),
      originalVersion,
      audioDescription,
      signLanguage,
      clearSpeech,
      width,
      height,
      ...(videoDimensions ? { videoDimensions } : {}),
      availableUntil,
      ...(sourceAvailability ? { sourceAvailability } : {}),
      ...(Object.keys(extraPayload).length > 0 ? { extraJson: JSON.stringify(extraPayload) } : {}),
      status: "ok",
    };
  },

  async resolveStream(url, ctx): Promise<ResolvedStream | null> {
    const hashHeight = getStreamHeight(url);
    const cleanUrl = hashHeight !== undefined ? url.split("#")[0] : url;
    if (!isOrfHlsUrl(cleanUrl)) return null;
    if (!(await isOrfEnabled())) return null;
    const stored = await getStoredEnrichment(cleanUrl);
    if (stored && stored.sourceModule !== "orf") return null;
    if (!stored && !hasOrfHlsHint(cleanUrl)) return null;

    const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
    const inspected = await inspectOrfHls(
      cleanUrl,
      budget,
      ctx.signal,
      ctx.maxHeight ?? hashHeight
    );
    if (!inspected || inspected.geoblocked || !inspected.videoUrl) return null;
    return {
      videoUrl: inspected.videoUrl,
      ...(inspected.audioUrl ? { audioUrl: inspected.audioUrl } : {}),
      ...(inspected.audioLanguage ? { language: inspected.audioLanguage } : {}),
      ...(inspected.width !== null ? { width: inspected.width } : {}),
      ...(inspected.height !== null ? { height: inspected.height } : {}),
      originalVersion: inspected.originalVersion,
      clearSpeech: inspected.clearSpeech,
      ...(inspected.secondaryAudio ? { secondaryAudio: inspected.secondaryAudio } : {}),
      ...(inspected.subtitleTracks.length > 0 ? { subtitleTracks: inspected.subtitleTracks } : {}),
    };
  },

  isEnabled: isOrfEnabled,

  async getStatus() {
    const enabled = await isOrfEnabled();
    return { enabled, healthy: true };
  },
};
