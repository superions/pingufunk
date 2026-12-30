import { HttpRequestBudget } from "@/lib/fetch-retry";
import { isProbeableMp4, probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import type { ApiResultItem } from "@/types";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  type SourceEnrichmentContext,
  type SourceFacts,
  type SourceModule,
} from "../types";

/**
 * Fallback source module for remaining generic broadcasters (KiKA, Phoenix, etc.).
 * Uses catalogue metadata plus optional bounded MP4 header probing (audio language + video dimensions).
 */
export const genericSource: SourceModule = {
  id: "generic",
  displayName: "Generic",
  name: "Mediathek Generic",
  description: "KiKA, Phoenix und weitere generische Mediathek-Sender (MP4-Header-Probing)",
  supportsStreaming: false,
  enrichmentProfile: {
    ...DEFAULT_HTTP_ENRICHMENT_PROFILE,
    fallbackToGeneric: false,
  },
  matches(_item: ApiResultItem): boolean {
    return true;
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    const probeTarget = urls.find((url) => isProbeableMp4(url));
    if (!probeTarget) return null;

    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 4_000);
    const facts = await probeMp4MediaFacts(probeTarget, budget, true, undefined, ctx.signal);
    const dim = facts.videoDimensions;
    const audioLanguage = facts.audioLanguage ?? item.audioLanguage ?? null;
    if (!audioLanguage && !dim) return null;
    return {
      sourceModule: "generic",
      audioLanguage,
      originalVersion: item.originalVersion ?? false,
      audioDescription: item.audioDescription ?? false,
      signLanguage: item.signLanguage ?? false,
      clearSpeech: item.clearSpeech ?? false,
      width: dim?.width ?? null,
      height: dim?.height ?? null,
      ...(dim ? { videoDimensions: [{ url: probeTarget, ...dim }] } : {}),
      ...(facts.mediaCodecs ? { mediaCodecs: facts.mediaCodecs } : {}),
      status: "ok",
    };
  },
  async isEnabled() {
    return true;
  },
  async getStatus() {
    return { enabled: true, healthy: true };
  },
};
