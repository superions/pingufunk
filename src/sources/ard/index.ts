import { HttpRequestBudget } from "@/lib/fetch-retry";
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
import { resolveArdHls } from "./hls";
import { buildArdExpandedSlotItem, selectLiveArdRenditions } from "./live-fallback";
import {
  ardDimensions,
  ardEdition,
  extractArdOriginalAudioTrack,
  fallbackArdCatalogueSubtitle,
  hasArdHlsHint,
  isArdHlsUrl,
  isArdProgressiveMp4,
  matchArdMediaEntries,
  mergeArdSubtitleTracks,
} from "./media";
import { ardVideoId, fetchArdSourceResult } from "./page-gateway";
import { buildEffectiveArdAvailability, resolveArdSlotFacts } from "./slot-facts";

export { ardEdition, isArdHlsUrl, isArdProgressiveMp4, matchArdMediaEntries } from "./media";
export { ardVideoId, getArdSource } from "./page-gateway";

export const ardSource: SourceModule = {
  id: "ard",
  displayName: "ARD",
  name: "ARD Mediathek",
  description: "ARD-Verbund (Das Erste, BR, NDR, WDR, SWR, MDR, HR, RBB, SR, ONE)",
  supportsStreaming: true,
  enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
  canaryChannels: ["ard"],
  matches(item: ApiResultItem): boolean {
    return ardVideoId(item.url_website) !== null;
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    const id = ardVideoId(item.url_website);
    if (!id) return null;
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
    const sourceResult = await fetchArdSourceResult(id, budget, ctx.signal);
    if (sourceResult.status === "unavailable" || sourceResult.status === "fsk_time_gated") {
      return {
        sourceModule: "ard",
        audioLanguage: null,
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        status: sourceResult.status,
      };
    }
    if (sourceResult.status !== "ok") return null;
    const source = sourceResult.data;
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    const matchedSlotUrls = urls.filter(
      (url) => matchArdMediaEntries(source.media, url).length > 0
    );
    const liveFallback =
      matchedSlotUrls.length === 0
        ? (selectLiveArdRenditions(source.media, item, source.signLanguageMedia)[0] ?? null)
        : null;
    const primaryUrl =
      liveFallback?.liveUrl ??
      urls.find((url) => ardEdition(source.media, url) !== null) ??
      matchedSlotUrls[0] ??
      urls[0];
    if (!primaryUrl) return null;

    const activeMediaPool = liveFallback?.fromSignLanguageStream
      ? source.signLanguageMedia
      : source.media;
    const subtitleTracks = mergeArdSubtitleTracks(
      source.subtitleTracks,
      fallbackArdCatalogueSubtitle(item)
    );
    const ovAudioTrack = extractArdOriginalAudioTrack(source.media);
    const slot = await resolveArdSlotFacts(
      id,
      activeMediaPool,
      primaryUrl,
      subtitleTracks,
      ovAudioTrack,
      budget,
      ctx.signal
    );
    const effectiveOriginalVersion =
      slot.originalVersion ||
      (liveFallback?.catalogueEdition === "original_version" && slot.audioLanguage !== "de");
    const effectiveSignLanguage =
      slot.signLanguage || liveFallback?.catalogueEdition === "sign_language";
    const effectiveAudioEvidence = effectiveSignLanguage ? undefined : slot.audioEvidence;

    const videoDimensions = (liveFallback ? [liveFallback.liveUrl] : urls)
      .map((url) => {
        const dim = ardDimensions(activeMediaPool, url);
        return dim ? { url, ...dim } : null;
      })
      .filter((entry): entry is { url: string; width: number; height: number } => entry !== null);
    if (slot.effectiveDim && !videoDimensions.some((entry) => entry.url === primaryUrl)) {
      videoDimensions.push({ url: primaryUrl, ...slot.effectiveDim });
    }
    const primaryDim = videoDimensions.find((d) => d.url === primaryUrl) ?? videoDimensions[0];

    const effectiveAvailability = buildEffectiveArdAvailability(
      source.availability,
      liveFallback ? [liveFallback.liveUrl] : matchedSlotUrls
    );

    const extraPayload: Record<string, unknown> = {};
    if (slot.bandwidthBps && slot.bandwidthBps > 0) extraPayload.bandwidthBps = slot.bandwidthBps;
    if (subtitleTracks.length > 0) extraPayload.subtitleTracks = subtitleTracks;
    if (slot.audioTracks.length > 0) extraPayload.audioTracks = slot.audioTracks;

    return {
      sourceModule: "ard",
      audioLanguage: slot.audioLanguage,
      ...(slot.subtitleLanguages[0] ? { subtitleLanguage: slot.subtitleLanguages[0] } : {}),
      ...(slot.subtitleLanguages.length > 0 ? { subtitleLanguages: slot.subtitleLanguages } : {}),
      ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
      ...(slot.audioTracks.length > 0 ? { audioTracks: slot.audioTracks } : {}),
      ...(slot.mediaCodecs ? { mediaCodecs: slot.mediaCodecs } : {}),
      originalVersion: effectiveOriginalVersion,
      audioDescription: slot.audioDescription,
      signLanguage: effectiveSignLanguage,
      clearSpeech: slot.clearSpeech,
      width: primaryDim?.width ?? null,
      height: primaryDim?.height ?? null,
      videoDimensions,
      availableUntil: source.availableUntil,
      sourceAvailability: effectiveAvailability,
      ...(liveFallback ? { resolvedUrl: liveFallback.liveUrl } : {}),
      ...(effectiveAudioEvidence ? { sourceAudioEvidence: effectiveAudioEvidence } : {}),
      ...(Object.keys(extraPayload).length > 0 ? { extraJson: JSON.stringify(extraPayload) } : {}),
      status: "ok",
    };
  },
  async enrichRenditions(
    item: ApiResultItem,
    ctx: SourceEnrichmentContext
  ): Promise<ApiResultItem[] | null> {
    const id = ardVideoId(item.url_website);
    if (!id) return null;
    const slots = ["url_video_hd", "url_video", "url_video_low"] as const;
    const isSupportedSlot = (url: string) => isArdProgressiveMp4(url) || isArdHlsUrl(url);
    if (!slots.some((slot) => item[slot] && isSupportedSlot(item[slot]))) return null;
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
    const sourceResult = await fetchArdSourceResult(id, budget, ctx.signal);
    if (sourceResult.status === "unavailable" || sourceResult.status === "fsk_time_gated") {
      ctx.onUnavailableReason?.(sourceResult.status);
      return [];
    }
    if (sourceResult.status !== "ok") return null;
    const source = sourceResult.data;

    const subtitleTracks = mergeArdSubtitleTracks(
      source.subtitleTracks,
      fallbackArdCatalogueSubtitle(item)
    );
    const ovAudioTrack = extractArdOriginalAudioTrack(source.media);
    const output: ApiResultItem[] = [];
    const conflictFallbacks: ApiResultItem[] = [];

    const buildExpandedItem = async (
      slot: (typeof slots)[number],
      url: string,
      mediaPool: typeof source.media,
      opts?: {
        resolvedFromUrl?: string;
        forceOriginalVersion?: boolean;
        forceSignLanguage?: boolean;
      }
    ) => {
      const resolved = await resolveArdSlotFacts(
        id,
        mediaPool,
        url,
        subtitleTracks,
        ovAudioTrack,
        budget,
        ctx.signal
      );
      const built = buildArdExpandedSlotItem(
        item,
        slot,
        url,
        source.availability,
        resolved,
        subtitleTracks,
        opts
      );
      if (built.expanded) output.push(built.expanded);
      else if (built.conflict) conflictFallbacks.push(built.conflict);
    };

    let matchedAnySlot = false;
    for (const slot of slots) {
      const url = item[slot];
      if (!url || !isSupportedSlot(url)) continue;
      if (!matchArdMediaEntries(source.media, url).length) continue;
      matchedAnySlot = true;
      await buildExpandedItem(slot, url, source.media);
    }

    if (!matchedAnySlot && output.length === 0 && conflictFallbacks.length === 0) {
      for (const candidate of selectLiveArdRenditions(
        source.media,
        item,
        source.signLanguageMedia
      )) {
        await buildExpandedItem(
          candidate.slot,
          candidate.liveUrl,
          candidate.fromSignLanguageStream ? source.signLanguageMedia : source.media,
          {
            resolvedFromUrl: candidate.staleSlotUrl,
            forceOriginalVersion: candidate.catalogueEdition === "original_version",
            forceSignLanguage: candidate.catalogueEdition === "sign_language",
          }
        );
      }
    }

    return output.length ? output : conflictFallbacks.length ? conflictFallbacks : null;
  },
  async resolveStream(url, ctx): Promise<ResolvedStream | null> {
    const hashHeight = getStreamHeight(url);
    const cleanUrl = hashHeight !== undefined ? url.split("#")[0] : url;
    if (!isArdHlsUrl(cleanUrl)) return null;
    const stored = await getStoredEnrichment(cleanUrl);
    if (stored && stored.sourceModule !== "ard") return null;
    if (!stored && !hasArdHlsHint(cleanUrl)) return null;
    const resolved = await resolveArdHls(
      cleanUrl,
      ctx.budget,
      ctx.signal,
      ctx.maxHeight ?? hashHeight
    );
    if (!resolved) return null;
    return {
      videoUrl: resolved.videoUrl,
      ...(resolved.audioUrl ? { audioUrl: resolved.audioUrl } : {}),
      ...(resolved.language ? { language: resolved.language } : {}),
      ...(resolved.width !== null ? { width: resolved.width } : {}),
      ...(resolved.height !== null ? { height: resolved.height } : {}),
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
