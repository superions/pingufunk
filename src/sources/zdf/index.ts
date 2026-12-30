import { HttpRequestBudget } from "@/lib/fetch-retry";
import { stableUrlIdentity } from "@/lib/language-editions";
import { describeError, logger } from "@/lib/logger";
import { getStreamHeight } from "@/lib/stream-url";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import type { ApiResultItem } from "@/types";
import { getStoredEnrichment } from "../enrichment-store";
import { isUnavailableEnrichmentStatus } from "../fsk-window";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  type ResolvedStream,
  type SourceAudioTrack,
  type SourceEnrichmentContext,
  type SourceFacts,
  type SourceModule,
} from "../types";
import { fetchZdfDocument } from "./document";
import { resolveZdfHls } from "./hls";
import { buildEffectiveZdfAvailability } from "./ptmd";
import {
  applyFactsToItem,
  buildZdfAudioEvidence,
  buildZdfEnrichedFacts,
  buildZdfSlotItem,
  extractZdfOriginalAudioTrack,
  fallbackCatalogueSubtitle,
  matchRenditionByUrl,
  mergeSubtitleTracks,
  pickBestDocumentRendition,
  probeFallbackFacts,
  reconcileZdfMp4Probe,
  subtitleLanguageCodes,
  type ZdfVideoSlot,
} from "./renditions";
import type { ZdfDocumentData } from "./types";
import {
  hasZdfHlsHint,
  isZdfChannel,
  isZdfHlsUrl,
  isZdfProgressiveMp4,
  normalizeZdfWebsiteUrl,
} from "./urls";

export { isAllowedZdfMetadataUrl, normalizeZdfWebsiteUrl } from "./urls";
export { extractZdfPageDocument, fetchZdfDocument } from "./document";
export { parseZdfPtmdPayload } from "./ptmd";
export { extractZdfOriginalAudioTrack } from "./renditions";
export { inspectZdfHlsManifest } from "./hls";

const ZDF_VIDEO_SLOTS: readonly ZdfVideoSlot[] = ["url_video_hd", "url_video", "url_video_low"];
const ZDF_ENRICHMENT_TIMEOUT_MS = 8_000;
const ZDF_MIN_PROBE_REMAINING_MS = 500;

/**
 * Merge optional HLS audio tracks with a verified progressive OV-MP4 track, attaching the
 * OV-MP4 exclusively to verified progressive MP4 German standard slots (never HLS, OV, AD,
 * DGS, Clear-Speech, or unverified slots).
 */
function mergeZdfAudioTracks(
  hlsTracks: SourceAudioTrack[] | undefined,
  ovTrack: SourceAudioTrack | null,
  mainUrl: string,
  edition: {
    verified: boolean;
    audioLanguage: string | null;
    originalVersion: boolean;
    audioDescription: boolean;
    signLanguage: boolean;
    clearSpeech: boolean;
  }
): SourceAudioTrack[] {
  const result: SourceAudioTrack[] = [...(hlsTracks ?? [])];
  if (
    edition.verified &&
    ovTrack?.url &&
    isZdfProgressiveMp4(mainUrl) &&
    edition.audioLanguage === "de" &&
    !edition.originalVersion &&
    !edition.audioDescription &&
    !edition.signLanguage &&
    !edition.clearSpeech &&
    stableUrlIdentity(ovTrack.url) !== stableUrlIdentity(mainUrl) &&
    !result.some(
      (track) =>
        track.kind === "original" &&
        track.url &&
        stableUrlIdentity(track.url) === stableUrlIdentity(ovTrack.url!)
    )
  ) {
    result.push(ovTrack);
  }
  return result;
}

/**
 * Isolated ZDF / 3sat source module (ZDF, ZDFneo, ZDFinfo, ZDFtivi, 3sat).
 * Stage 1: Public HTML/JSON-LD/Next.js + PTMD v2 resolution (rights, expiry, editions, captions).
 * Stage 2: Shared RFC-8216 HLS master playlist inspection.
 * Stage 3: Graceful degradation to bounded MP4 header probing + Filmliste subtitle URL.
 */
export const zdfSource: SourceModule = {
  id: "zdf",
  displayName: "ZDF",
  name: "ZDF / 3sat Mediathek",
  description: "ZDF, ZDFneo, ZDFinfo, ZDFtivi & 3sat (PTMD, Ablaufdaten, Multi-Audio & HLS)",
  supportsStreaming: true,
  // ZDF/3sat requires multi-step HTML -> RSC/Next.js -> PTMD (+ optional HLS/MP4 probe) resolution.
  enrichmentProfile: {
    ...DEFAULT_HTTP_ENRICHMENT_PROFILE,
    timeoutMs: ZDF_ENRICHMENT_TIMEOUT_MS,
  },
  canaryChannels: ["zdf", "3sat"],

  matches(item: ApiResultItem): boolean {
    if (isZdfChannel(item.channel)) return true;
    if (normalizeZdfWebsiteUrl(item.url_website) !== null) return true;
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    return urls.some((url) => hasZdfHlsHint(url));
  },

  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    const budget =
      ctx.budget ?? new HttpRequestBudget(10, ctx.timeoutMs ?? ZDF_ENRICHMENT_TIMEOUT_MS);
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    const normalizedWebsite = normalizeZdfWebsiteUrl(item.url_website);

    let doc: ZdfDocumentData | null = null;
    if (normalizedWebsite) {
      try {
        doc = await fetchZdfDocument(normalizedWebsite.url, budget, ctx.signal);
      } catch (error) {
        logger.warn("ZDF", "Stage-1 ZDF/3sat document resolution failed; degrading gracefully", {
          ...describeError(error),
        });
        recordDecision("catalogue", "source_response_invalid", "unavailable");
      }
    }

    if (doc && (doc.geoblocked || doc.fskBlocked || doc.drmProtected || doc.expired)) {
      const isFskOnly = doc.fskBlocked && !doc.geoblocked && !doc.drmProtected && !doc.expired;
      recordDecision("availability", "rights_expired", "unavailable");
      return {
        sourceModule: "zdf",
        audioLanguage: null,
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        availableUntil: doc.availableUntil,
        sourceAvailability: doc.availability,
        status: isFskOnly ? "fsk_time_gated" : "unavailable",
      };
    }

    const subtitleTracks = mergeSubtitleTracks(
      doc?.subtitleTracks ?? [],
      fallbackCatalogueSubtitle(item)
    );
    const hlsUrl =
      urls.find((url) => isZdfHlsUrl(url)) ??
      doc?.renditions.find((r) => r.protocol === "hls")?.url;

    const docMatch = doc ? pickBestDocumentRendition(doc, urls) : null;
    const docRendition = docMatch?.rendition ?? null;
    let hlsFacts = null;
    if (hlsUrl && (!docRendition || docRendition.width === null || !docRendition.audioLanguage)) {
      try {
        hlsFacts = await resolveZdfHls(hlsUrl, budget, ctx.signal);
      } catch (error) {
        logger.warn("ZDF", "Stage-2 ZDF/3sat HLS inspection failed", {
          ...describeError(error),
        });
      }
    }

    const mergedSubtitles = mergeSubtitleTracks(subtitleTracks, hlsFacts?.subtitleTracks ?? []);
    const subtitleLanguages = subtitleLanguageCodes(mergedSubtitles);

    if (doc || hlsFacts) {
      const primaryUrl = docMatch?.matchedUrl ?? urls[0] ?? docRendition?.url ?? hlsUrl ?? "";
      const { width, height, audioLanguage, mediaCodecs } = await reconcileZdfMp4Probe({
        url: primaryUrl,
        width: docRendition?.width ?? hlsFacts?.width ?? null,
        height: docRendition?.height ?? hlsFacts?.height ?? null,
        audioLanguage: docRendition?.audioLanguage ?? hlsFacts?.language ?? null,
        isStemMatch: docMatch !== null && !docMatch.exactUrl,
        budget,
        signal: ctx.signal,
      });

      const originalVersion = docRendition?.originalVersion ?? hlsFacts?.originalVersion ?? false;
      const audioDescription =
        docRendition?.audioDescription ?? hlsFacts?.audioDescription ?? false;
      const signLanguage = docRendition?.signLanguage ?? hlsFacts?.signLanguage ?? false;
      const clearSpeech = docRendition?.clearSpeech ?? hlsFacts?.clearSpeech ?? false;
      const audioTracks = mergeZdfAudioTracks(
        isZdfHlsUrl(primaryUrl)
          ? hlsFacts?.audioTracks.length
            ? hlsFacts.audioTracks
            : doc?.audioTracks
          : undefined,
        doc ? extractZdfOriginalAudioTrack(doc.renditions) : null,
        primaryUrl,
        {
          verified: docRendition !== null,
          audioLanguage,
          originalVersion,
          audioDescription,
          signLanguage,
          clearSpeech,
        }
      );

      return buildZdfEnrichedFacts({
        doc,
        urls,
        primaryUrl,
        canonicalId: doc?.canonicalId ?? normalizedWebsite?.canonicalId,
        audioLanguage,
        originalVersion,
        audioDescription,
        signLanguage,
        clearSpeech,
        width,
        height,
        bandwidthBps: docRendition?.bandwidthBps ?? hlsFacts?.bandwidthBps ?? null,
        ...((mediaCodecs ?? hlsFacts?.mediaCodecs)
          ? { mediaCodecs: mediaCodecs ?? hlsFacts?.mediaCodecs }
          : {}),
        subtitleTracks: mergedSubtitles,
        subtitleLanguages,
        audioTracks,
      });
    }

    return probeFallbackFacts(item, ctx);
  },

  async enrichRenditions(
    item: ApiResultItem,
    ctx: SourceEnrichmentContext
  ): Promise<ApiResultItem[] | null> {
    const activeSlots = ZDF_VIDEO_SLOTS.filter((slot) => Boolean(item[slot]));
    const distinctUrls = new Set(activeSlots.map((slot) => item[slot]));

    const normalizedWebsite =
      distinctUrls.size > 1 ? normalizeZdfWebsiteUrl(item.url_website) : null;
    if (!normalizedWebsite) {
      const facts = await zdfSource.enrich(item, ctx);
      if (!facts) return null;
      if (isUnavailableEnrichmentStatus(facts.status)) {
        ctx.onUnavailableReason?.(
          facts.status === "fsk_time_gated" ? "fsk_time_gated" : "unavailable"
        );
        return [];
      }
      return [applyFactsToItem(item, facts)];
    }

    const budget =
      ctx.budget ?? new HttpRequestBudget(12, ctx.timeoutMs ?? ZDF_ENRICHMENT_TIMEOUT_MS);
    let doc: ZdfDocumentData | null = null;
    try {
      doc = await fetchZdfDocument(normalizedWebsite.url, budget, ctx.signal);
    } catch (error) {
      logger.warn("ZDF", "Multi-slot ZDF/3sat document fetch failed; falling back to probe", {
        ...describeError(error),
      });
      recordDecision("catalogue", "source_response_invalid", "unavailable");
    }

    if (doc && (doc.geoblocked || doc.fskBlocked || doc.drmProtected || doc.expired)) {
      const isFskOnly = doc.fskBlocked && !doc.geoblocked && !doc.drmProtected && !doc.expired;
      recordDecision("availability", "rights_expired", "unavailable");
      ctx.onUnavailableReason?.(isFskOnly ? "fsk_time_gated" : "unavailable");
      return [];
    }

    const subtitleTracks = mergeSubtitleTracks(
      doc?.subtitleTracks ?? [],
      fallbackCatalogueSubtitle(item)
    );
    const subtitleLanguages = subtitleLanguageCodes(subtitleTracks);
    const canonicalId = doc?.canonicalId ?? normalizedWebsite.canonicalId;
    const slotUrls = activeSlots.map((slot) => item[slot]);
    const effectiveAvailability = buildEffectiveZdfAvailability(doc, slotUrls);
    const ovAudioTrack = doc ? extractZdfOriginalAudioTrack(doc.renditions) : null;

    // Resolve all active slots concurrently within the bounded 8s budget while preserving
    // deterministic HD -> SD -> low output order.
    const slotResults = await Promise.all(
      activeSlots.map(async (slot) => {
        const url = item[slot];
        const match = doc ? matchRenditionByUrl(doc.renditions, url) : { status: "none" as const };
        if (match.status === "conflict") return null;

        const matched = match.status === "matched" ? match.rendition : null;
        const exactUrl = match.status === "matched" && match.exactUrl;

        const hasProbeTime = budget.deadlineAt - Date.now() >= ZDF_MIN_PROBE_REMAINING_MS;
        const { width, height, audioLanguage, mediaCodecs } = hasProbeTime
          ? await reconcileZdfMp4Probe({
              url,
              width: matched?.width ?? null,
              height: matched?.height ?? null,
              audioLanguage: matched?.audioLanguage ?? null,
              isStemMatch: matched !== null && !exactUrl,
              budget,
              signal: ctx.signal,
              minRemainingAttempts: 2,
            })
          : {
              width: matched?.width ?? null,
              height: matched?.height ?? null,
              audioLanguage: matched?.audioLanguage ?? null,
              mediaCodecs: undefined,
            };

        const originalVersion = matched?.originalVersion ?? item.originalVersion ?? false;
        const audioDescription = matched?.audioDescription ?? item.audioDescription ?? false;
        const signLanguage = matched?.signLanguage ?? item.signLanguage ?? false;
        const clearSpeech = matched?.clearSpeech ?? item.clearSpeech ?? false;

        const verified = Boolean(
          matched || audioLanguage !== null || (width !== null && height !== null)
        );
        const audioEvidence = buildZdfAudioEvidence(
          audioLanguage,
          audioDescription,
          signLanguage,
          url,
          canonicalId
        );
        const audioTracks = mergeZdfAudioTracks(
          isZdfHlsUrl(url) ? doc?.audioTracks : undefined,
          ovAudioTrack,
          url,
          {
            verified: matched !== null,
            audioLanguage,
            originalVersion,
            audioDescription,
            signLanguage,
            clearSpeech,
          }
        );
        return {
          verified,
          slotItem: buildZdfSlotItem(item, slot, url, {
            audioLanguage,
            originalVersion,
            audioDescription,
            signLanguage,
            clearSpeech,
            width,
            height,
            bandwidthBps: matched?.bandwidthBps ?? null,
            ...(mediaCodecs ? { mediaCodecs } : {}),
            subtitleTracks,
            subtitleLanguages,
            audioTracks,
            effectiveAvailability,
            audioEvidence,
          }),
        };
      })
    );

    const output: ApiResultItem[] = [];
    let anySlotVerified = false;
    for (const entry of slotResults) {
      if (!entry) continue;
      if (entry.verified) anySlotVerified = true;
      output.push(entry.slotItem);
    }

    if (!anySlotVerified && !doc?.availableUntil) {
      if (budget.deadlineAt - Date.now() < ZDF_MIN_PROBE_REMAINING_MS) return null;
      const fallback = await probeFallbackFacts(item, ctx);
      return fallback ? [applyFactsToItem(item, fallback)] : null;
    }

    return output.length > 0 ? output : null;
  },

  async resolveStream(url, ctx): Promise<ResolvedStream | null> {
    const hashHeight = getStreamHeight(url);
    const cleanUrl = hashHeight !== undefined ? url.split("#")[0] : url;
    if (!isZdfHlsUrl(cleanUrl)) return null;
    const matchedByHint = hasZdfHlsHint(cleanUrl);
    if (!matchedByHint) {
      const stored = await getStoredEnrichment(cleanUrl);
      if (stored?.sourceModule !== "zdf") return null;
    }
    const resolved = await resolveZdfHls(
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
