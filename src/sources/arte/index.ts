import { HttpRequestBudget } from "@/lib/fetch-retry";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { isProbeableMp4, probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import { getConfiguredLanguagePolicy } from "@/lib/settings";
import type { ApiResultItem } from "@/types";
import { mediaSourceIdentity } from "../enrichment-store";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  type ResolvedStream,
  type SourceEnrichmentContext,
  type SourceFacts,
  type SourceMediaCodecs,
  type SourceModule,
} from "../types";
import {
  arteHlsAudioMetadata,
  arteLocaleFromWebsite,
  arteVideoId,
  inspectArteHls,
  isArteHls,
  isArteProgressiveUrl,
  parseArteHls,
  parseArteProgressiveEdition,
  resolveArteHls,
} from "./hls";
import { fetchArteRightsAvailability, resolveArteSeriesEditions } from "./player";
import {
  ARTE_SLOTS,
  enrichArteRenditionsViaPlayerV2,
  enrichArteViaPlayerV2,
  enrichMultiSlotProgressiveArte,
  extractDirectArteSubtitle,
  mergeArteSubtitleTracks,
  mergeSubtitleLanguages,
} from "./player-fallback";

export {
  arteHlsAudioMetadata,
  arteLocaleFromWebsite,
  arteVideoId,
  isArteHls,
  parseArteHls,
  parseArteProgressiveEdition,
  resolveArteSeriesEditions,
};

function applyArteFactsToItem(item: ApiResultItem, facts: SourceFacts): ApiResultItem {
  let bandwidthBps: number | undefined;
  if (facts.extraJson) {
    try {
      const parsedExtra = JSON.parse(facts.extraJson) as { bandwidthBps?: unknown };
      if (typeof parsedExtra.bandwidthBps === "number" && parsedExtra.bandwidthBps > 0) {
        bandwidthBps = parsedExtra.bandwidthBps;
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
    ...(facts.mediaCodecs ? { sourceMediaCodecs: facts.mediaCodecs } : {}),
    ...(bandwidthBps ? { bandwidthBps } : {}),
    ...(facts.originalVersion !== undefined ? { originalVersion: facts.originalVersion } : {}),
    ...(facts.audioDescription ? { audioDescription: true } : {}),
    ...(facts.signLanguage ? { signLanguage: true } : {}),
    ...(facts.clearSpeech ? { clearSpeech: true } : {}),
    ...(facts.videoDimensions?.length ? { sourceVideoDimensions: facts.videoDimensions } : {}),
    ...(facts.sourceAvailability ? { sourceAvailability: facts.sourceAvailability } : {}),
    ...(facts.sourceAudioEvidence ? { sourceAudioEvidence: facts.sourceAudioEvidence } : {}),
    ...(facts.verifiedProviderItemId
      ? { verifiedProviderItemId: facts.verifiedProviderItemId }
      : {}),
  };
}

export const arteSource: SourceModule = {
  id: "arte",
  displayName: "ARTE",
  name: "ARTE Mediathek",
  description: "ARTE Player v2 & Multi-Audio HLS Manifeste",
  supportsStreaming: true,
  enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
  canaryChannels: ["arte"],
  matches(item: ApiResultItem): boolean {
    if (arteVideoId(item.url_website) !== null) return true;
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    return urls.some((url) => isArteHls(url) || isArteProgressiveUrl(url));
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    const id = arteVideoId(item.url_website);
    const locale = arteLocaleFromWebsite(item.url_website);
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    const hlsUrl = urls.find((url) => isArteHls(url, id ?? undefined));
    if (hlsUrl) {
      const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
      const parsed = await inspectArteHls(hlsUrl, budget, ctx.signal);
      const rights = id
        ? await fetchArteRightsAvailability(id, urls, budget, ctx.signal, locale)
        : null;
      if (rights?.geoblocked) {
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
      const directSubtitles = extractDirectArteSubtitle(item, parsed.hohSubtitleLanguages);
      const subtitleTracks = mergeArteSubtitleTracks(directSubtitles, parsed.subtitleTracks);
      const subtitleLanguages = mergeSubtitleLanguages(parsed.subtitleLanguages, subtitleTracks);
      const extraPayload: Record<string, unknown> = {};
      if (parsed.bandwidthBps && parsed.bandwidthBps > 0) {
        extraPayload.bandwidthBps = parsed.bandwidthBps;
      }
      if (subtitleTracks.length > 0) {
        extraPayload.subtitleTracks = subtitleTracks;
      }
      if (parsed.mediaCodecs) {
        extraPayload.mediaCodecs = parsed.mediaCodecs;
      }
      return {
        sourceModule: "arte",
        audioLanguage: parsed.audioLanguage,
        ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
        ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
        ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
        ...(parsed.mediaCodecs ? { mediaCodecs: parsed.mediaCodecs } : {}),
        originalVersion: parsed.originalVersion,
        audioDescription: parsed.audioDescription,
        signLanguage: parsed.signLanguage,
        clearSpeech: parsed.clearSpeech,
        width: parsed.width,
        height: parsed.height,
        videoDimensions: [{ url: hlsUrl, width: parsed.width, height: parsed.height }],
        ...(rights?.availableUntil ? { availableUntil: rights.availableUntil } : {}),
        ...(rights?.sourceAvailability ? { sourceAvailability: rights.sourceAvailability } : {}),
        ...(id ? { verifiedProviderItemId: { sourceModule: "arte", id } } : {}),
        ...(Object.keys(extraPayload).length > 0
          ? { extraJson: JSON.stringify(extraPayload) }
          : {}),
        status: "ok",
      };
    }

    const progressive = urls.find((url) => isArteProgressiveUrl(url));
    if (progressive) {
      const edition = parseArteProgressiveEdition(progressive, id ?? undefined);
      if (edition && (edition.audioLanguage || edition.originalVersion)) {
        const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
        const rights = id
          ? await fetchArteRightsAvailability(id, urls, budget, ctx.signal, locale)
          : null;
        if (rights?.geoblocked) {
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
        let dim: { width: number; height: number } | null = null;
        let mediaCodecs: SourceMediaCodecs | undefined;
        if (isProbeableMp4(progressive)) {
          try {
            const probed = await probeMp4MediaFacts(
              progressive,
              budget,
              true,
              undefined,
              ctx.signal
            );
            dim = probed.videoDimensions;
            mediaCodecs = probed.mediaCodecs;
          } catch {
            /* Keep filename-derived edition even when range probe is unavailable. */
          }
        }
        const directSubtitles = extractDirectArteSubtitle(item);
        const subtitleLanguages = mergeSubtitleLanguages(
          [],
          directSubtitles,
          edition.subtitleLanguage
        );
        return {
          sourceModule: "arte",
          audioLanguage: edition.audioLanguage,
          ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
          ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
          ...(directSubtitles.length > 0 ? { subtitleTracks: directSubtitles } : {}),
          ...(mediaCodecs ? { mediaCodecs } : {}),
          originalVersion: edition.originalVersion,
          audioDescription: edition.audioDescription,
          signLanguage: Boolean(edition.signLanguage),
          clearSpeech: false,
          width: dim?.width ?? null,
          height: dim?.height ?? null,
          ...(dim ? { videoDimensions: [{ url: progressive, ...dim }] } : {}),
          ...(rights?.availableUntil ? { availableUntil: rights.availableUntil } : {}),
          ...(rights?.sourceAvailability ? { sourceAvailability: rights.sourceAvailability } : {}),
          ...(id ? { verifiedProviderItemId: { sourceModule: "arte", id } } : {}),
          ...(edition.audioLanguage === "de" &&
          !edition.audioDescription &&
          !edition.signLanguage &&
          id
            ? {
                sourceAudioEvidence: {
                  provider: "arte_hbbtv",
                  videoId: id,
                  language: "de",
                  mediaIdentity: mediaSourceIdentity(progressive),
                },
              }
            : {}),
          status: "ok",
        };
      }
    }

    if (!id) return null;
    return enrichArteViaPlayerV2(item, id, urls, ctx);
  },
  async enrichRenditions(
    item: ApiResultItem,
    ctx: SourceEnrichmentContext
  ): Promise<ApiResultItem[] | null> {
    const id = arteVideoId(item.url_website);
    const activeSlots = ARTE_SLOTS.filter((slot) => Boolean(item[slot]));
    if (activeSlots.length === 0) return null;

    const distinctProgressiveSlots = activeSlots.filter((slot) => isArteProgressiveUrl(item[slot]));
    if (distinctProgressiveSlots.length > 1) {
      return enrichMultiSlotProgressiveArte(item, id, distinctProgressiveSlots, ctx);
    }

    if (
      activeSlots.some(
        (slot) => isArteHls(item[slot], id ?? undefined) || isArteProgressiveUrl(item[slot])
      )
    ) {
      const facts = await arteSource.enrich(item, ctx);
      if (!facts) return null;
      return facts.status === "unavailable" ? [] : [applyArteFactsToItem(item, facts)];
    }

    if (!id) return null;
    return enrichArteRenditionsViaPlayerV2(item, id, activeSlots, ctx);
  },
  async resolveStream(url, ctx): Promise<ResolvedStream | null> {
    if (!isArteHls(url)) return null;
    const policy = await getConfiguredLanguagePolicy().catch(() => DEFAULT_LANGUAGE_POLICY);
    const resolved = await resolveArteHls(url, ctx.budget, ctx.signal, ctx.maxHeight, {
      allowOriginalAudio: policy.includeOriginalAudio || policy.includeGermanSubtitleOnly,
      allowAudioDescription: policy.includeAudioDescription,
      allowSignLanguage: policy.includeSignLanguage,
    });
    return {
      videoUrl: resolved.videoUrl,
      audioUrl: resolved.audioUrl,
      ...(resolved.audioLanguage ? { language: resolved.audioLanguage } : {}),
      width: resolved.width,
      height: resolved.height,
      originalVersion: resolved.originalVersion,
      clearSpeech: resolved.clearSpeech,
      ...(resolved.secondaryAudio ? { secondaryAudio: resolved.secondaryAudio } : {}),
      ...(resolved.subtitleTracks.length > 0 ? { subtitleTracks: resolved.subtitleTracks } : {}),
    };
  },
  async isEnabled() {
    return true;
  },
  async getStatus() {
    return { enabled: true, healthy: true };
  },
};
