import { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import { getStreamHeight } from "@/lib/stream-url";
import { isProbeableMp4, probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import { normalizeLanguageIso639_1 } from "@/lib/languages";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { stableUrlIdentity } from "@/lib/language-editions";
import type { ApiResultItem } from "@/types";
import { getStoredEnrichment, mediaSourceIdentity } from "../enrichment-store";
import type {
  ResolvedStream,
  SourceEnrichmentContext,
  SourceFacts,
  SourceModule,
  SourceSubtitleTrack,
} from "../types";
import { fetchZdfDocument } from "./document";
import { resolveZdfHls } from "./hls";
import { buildZdfAvailability } from "./ptmd";
import type { ZdfDocumentData, ZdfMediaRendition } from "./types";
import {
  hasZdfHlsHint,
  isSafeHttpsMediaUrl,
  isZdfChannel,
  isZdfHlsUrl,
  normalizeZdfWebsiteUrl,
} from "./urls";

export {
  hasZdfHlsHint,
  isAllowedZdfMetadataUrl,
  isSafeHttpsMediaUrl,
  isZdfChannel,
  isZdfHlsUrl,
  isZdfProgressiveMp4,
  normalizeZdfWebsiteUrl,
} from "./urls";
export { extractZdfPageDocument, fetchZdfDocument } from "./document";
export { parseZdfPtmdPayload } from "./ptmd";
export { inspectZdfHlsManifest, resolveZdfHls } from "./hls";

function fallbackCatalogueSubtitle(item: ApiResultItem): SourceSubtitleTrack[] {
  const url = item.url_subtitle?.trim();
  if (!url || !isSafeHttpsMediaUrl(url)) return [];
  const lower = url.toLowerCase();
  const format = lower.includes(".vtt")
    ? "vtt"
    : lower.includes(".srt")
      ? "srt"
      : lower.includes("ttml")
        ? "ttml"
        : "xml";
  return [{ url, language: "deu", format }];
}

function mergeSubtitleTracks(
  primary: SourceSubtitleTrack[],
  fallback: SourceSubtitleTrack[]
): SourceSubtitleTrack[] {
  const seen = new Set<string>();
  const merged: SourceSubtitleTrack[] = [];
  for (const track of [...primary, ...fallback]) {
    const key = stableUrlIdentity(track.url);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(track);
  }
  return merged;
}

function subtitleLanguageCodes(tracks: SourceSubtitleTrack[]): string[] {
  const codes = new Set<string>();
  for (const track of tracks) {
    const iso1 = normalizeLanguageIso639_1(track.language);
    if (iso1 && iso1 !== "und") codes.add(iso1);
  }
  return [...codes];
}

function matchRenditionByUrl(
  renditions: ZdfMediaRendition[],
  url: string
): ZdfMediaRendition | null {
  const targetId = stableUrlIdentity(url);
  const matches = renditions.filter((entry) => stableUrlIdentity(entry.url) === targetId);
  if (matches.length === 0) return null;
  // Fail closed on conflicting audio editions for the exact same media URL.
  const distinctKinds = new Set(matches.map((m) => `${m.audioLanguage ?? ""}:${m.audioKind}`));
  return distinctKinds.size === 1 ? matches[0] : null;
}

function pickBestDocumentRendition(doc: ZdfDocumentData, urls: string[]): ZdfMediaRendition | null {
  for (const url of urls) {
    const matched = matchRenditionByUrl(doc.renditions, url);
    if (matched) return matched;
  }
  const standardGerman = doc.renditions.find(
    (entry) =>
      entry.audioLanguage === "de" &&
      !entry.audioDescription &&
      !entry.signLanguage &&
      !entry.clearSpeech
  );
  return standardGerman ?? doc.renditions[0] ?? null;
}

function applyFactsToItem(item: ApiResultItem, facts: SourceFacts): ApiResultItem {
  let bandwidthBps: number | undefined;
  if (facts.extraJson) {
    try {
      const parsed = JSON.parse(facts.extraJson) as { bandwidthBps?: unknown };
      if (typeof parsed.bandwidthBps === "number" && parsed.bandwidthBps > 0) {
        bandwidthBps = parsed.bandwidthBps;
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
    ...(facts.audioTracks?.length ? { sourceAudioTracks: facts.audioTracks } : {}),
    ...(bandwidthBps ? { bandwidthBps } : {}),
    originalVersion: facts.originalVersion,
    ...(facts.audioDescription ? { audioDescription: true } : {}),
    ...(facts.signLanguage ? { signLanguage: true } : {}),
    ...(facts.clearSpeech ? { clearSpeech: true } : {}),
    ...(facts.videoDimensions?.length ? { sourceVideoDimensions: facts.videoDimensions } : {}),
    ...(facts.sourceAvailability ? { sourceAvailability: facts.sourceAvailability } : {}),
    ...(facts.sourceAudioEvidence ? { sourceAudioEvidence: facts.sourceAudioEvidence } : {}),
  };
}

function buildZdfAudioEvidence(
  audioLanguage: string | null,
  audioDescription: boolean,
  signLanguage: boolean,
  url: string,
  canonicalId: string | null | undefined
) {
  if (audioLanguage !== "de" || audioDescription || signLanguage || !url || !canonicalId) {
    return undefined;
  }
  return {
    provider: "zdf_media" as const,
    videoId: canonicalId,
    language: "de",
    mediaIdentity: mediaSourceIdentity(url),
  };
}

/** Graceful Stage-3 fallback: bounded MP4 header probing + Filmliste subtitle preservation. */
async function probeFallbackFacts(
  item: ApiResultItem,
  ctx: SourceEnrichmentContext
): Promise<SourceFacts | null> {
  const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
  const subtitleTracks = fallbackCatalogueSubtitle(item);
  const subtitleLanguages = subtitleLanguageCodes(subtitleTracks);

  const probeTarget = urls.find((url) => isProbeableMp4(url));
  if (!probeTarget) {
    if (subtitleTracks.length === 0) return null;
    return {
      sourceModule: "zdf",
      audioLanguage: item.audioLanguage ?? null,
      subtitleLanguage: subtitleLanguages[0] ?? null,
      subtitleLanguages,
      subtitleTracks,
      originalVersion: item.originalVersion ?? false,
      audioDescription: item.audioDescription ?? false,
      signLanguage: item.signLanguage ?? false,
      clearSpeech: item.clearSpeech ?? false,
      status: "ok",
    };
  }

  const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 4_000);
  const probed = await probeMp4MediaFacts(probeTarget, budget, true, undefined, ctx.signal);
  const dim = probed.videoDimensions;
  const audioLanguage = probed.audioLanguage ?? item.audioLanguage ?? null;
  if (!audioLanguage && !dim && subtitleTracks.length === 0) return null;

  return {
    sourceModule: "zdf",
    audioLanguage,
    subtitleLanguage: subtitleLanguages[0] ?? null,
    subtitleLanguages,
    ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
    originalVersion: item.originalVersion ?? false,
    audioDescription: item.audioDescription ?? false,
    signLanguage: item.signLanguage ?? false,
    clearSpeech: item.clearSpeech ?? false,
    width: dim?.width ?? null,
    height: dim?.height ?? null,
    ...(dim ? { videoDimensions: [{ url: probeTarget, ...dim }] } : {}),
    status: "ok",
  };
}

/**
 * Isolated ZDF / 3sat source module (ZDF, ZDFneo, ZDFinfo, ZDFtivi, 3sat).
 * Stage 1: Public HTML/JSON-LD/Next.js + PTMD v2 resolution (rights, expiry, editions, captions).
 * Stage 2: Shared RFC-8216 HLS master playlist inspection.
 * Stage 3: Graceful degradation to bounded MP4 header probing + Filmliste subtitle URL.
 */
export const zdfSource: SourceModule = {
  id: "zdf",
  name: "ZDF / 3sat Mediathek",
  description: "ZDF, ZDFneo, ZDFinfo, ZDFtivi & 3sat (PTMD, Ablaufdaten, Multi-Audio & HLS)",
  supportsStreaming: true,

  matches(item: ApiResultItem): boolean {
    if (isZdfChannel(item.channel)) return true;
    if (normalizeZdfWebsiteUrl(item.url_website) !== null) return true;
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    return urls.some((url) => hasZdfHlsHint(url));
  },

  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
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
        status: "unavailable",
      };
    }

    const subtitleTracks = mergeSubtitleTracks(
      doc?.subtitleTracks ?? [],
      fallbackCatalogueSubtitle(item)
    );
    const hlsUrl =
      urls.find((url) => isZdfHlsUrl(url)) ??
      doc?.renditions.find((r) => r.protocol === "hls")?.url;

    const docRendition = doc ? pickBestDocumentRendition(doc, urls) : null;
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
    const audioTracks =
      doc && doc.audioTracks.length > 0 ? doc.audioTracks : (hlsFacts?.audioTracks ?? []);

    if (doc || hlsFacts) {
      let audioLanguage = docRendition?.audioLanguage ?? hlsFacts?.language ?? null;
      const originalVersion = docRendition?.originalVersion ?? hlsFacts?.originalVersion ?? false;
      const audioDescription =
        docRendition?.audioDescription ?? hlsFacts?.audioDescription ?? false;
      const signLanguage = docRendition?.signLanguage ?? hlsFacts?.signLanguage ?? false;
      const clearSpeech = docRendition?.clearSpeech ?? hlsFacts?.clearSpeech ?? false;
      let width = docRendition?.width ?? hlsFacts?.width ?? null;
      let height = docRendition?.height ?? hlsFacts?.height ?? null;
      const primaryUrl = urls[0] ?? docRendition?.url ?? hlsUrl ?? "";

      // Enrich missing audio language or dimensions via bounded MP4 probe when Stage 1 was JSON-LD-only.
      if ((!width || !height || !audioLanguage) && primaryUrl && isProbeableMp4(primaryUrl)) {
        try {
          const probed = await probeMp4MediaFacts(primaryUrl, budget, true, undefined, ctx.signal);
          if (!width || !height) {
            width = probed.videoDimensions?.width ?? width;
            height = probed.videoDimensions?.height ?? height;
          }
          if (!audioLanguage && probed.audioLanguage) {
            audioLanguage = probed.audioLanguage;
          }
        } catch {
          /* Keep Stage-1 facts even when range probe fails. */
        }
      }

      const bandwidthBps = docRendition?.bandwidthBps ?? hlsFacts?.bandwidthBps ?? null;
      const videoDimensions =
        width && height && primaryUrl ? [{ url: primaryUrl, width, height }] : undefined;

      // Preserve page-declared expiry even when JSON-LD lacked inline PTMD renditions.
      const effectiveAvailability =
        doc?.availability.state === "declared_rights"
          ? doc.availability
          : doc && (doc.availableFrom || doc.availableUntil) && urls.length > 0
            ? buildZdfAvailability(
                doc.availableFrom ? doc.availableFrom.getTime() / 1000 : null,
                doc.availableUntil ? doc.availableUntil.getTime() / 1000 : null,
                urls,
                Date.now() / 1000
              )
            : undefined;

      const extraPayload: Record<string, unknown> = {};
      if (bandwidthBps && bandwidthBps > 0) extraPayload.bandwidthBps = bandwidthBps;
      if (mergedSubtitles.length > 0) extraPayload.subtitleTracks = mergedSubtitles;
      if (audioTracks.length > 0) extraPayload.audioTracks = audioTracks;

      const audioEvidence = buildZdfAudioEvidence(
        audioLanguage,
        audioDescription,
        signLanguage,
        primaryUrl,
        doc?.canonicalId ?? normalizedWebsite?.canonicalId
      );
      return {
        sourceModule: "zdf",
        audioLanguage,
        subtitleLanguage: subtitleLanguages[0] ?? null,
        subtitleLanguages,
        ...(mergedSubtitles.length > 0 ? { subtitleTracks: mergedSubtitles } : {}),
        ...(audioTracks.length > 0 ? { audioTracks } : {}),
        originalVersion,
        audioDescription,
        signLanguage,
        clearSpeech,
        width,
        height,
        ...(videoDimensions ? { videoDimensions } : {}),
        availableUntil: doc?.availableUntil ?? null,
        ...(effectiveAvailability ? { sourceAvailability: effectiveAvailability } : {}),
        ...(audioEvidence ? { sourceAudioEvidence: audioEvidence } : {}),
        ...(Object.keys(extraPayload).length > 0
          ? { extraJson: JSON.stringify(extraPayload) }
          : {}),
        status: "ok",
      };
    }

    return probeFallbackFacts(item, ctx);
  },

  async enrichRenditions(
    item: ApiResultItem,
    ctx: SourceEnrichmentContext
  ): Promise<ApiResultItem[] | null> {
    const slots = ["url_video_hd", "url_video", "url_video_low"] as const;
    const activeSlots = slots.filter((slot) => Boolean(item[slot]));
    const distinctUrls = new Set(activeSlots.map((slot) => item[slot]));

    const normalizedWebsite =
      distinctUrls.size > 1 ? normalizeZdfWebsiteUrl(item.url_website) : null;
    if (!normalizedWebsite) {
      const facts = await zdfSource.enrich(item, ctx);
      if (!facts) return null;
      return facts.status === "unavailable" ? [] : [applyFactsToItem(item, facts)];
    }

    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 5_000);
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
      recordDecision("availability", "rights_expired", "unavailable");
      return [];
    }

    if (!doc || doc.renditions.length === 0) {
      const fallback = await probeFallbackFacts(item, ctx);
      return fallback ? [applyFactsToItem(item, fallback)] : null;
    }

    const subtitleTracks = mergeSubtitleTracks(doc.subtitleTracks, fallbackCatalogueSubtitle(item));
    const subtitleLanguages = subtitleLanguageCodes(subtitleTracks);
    const canonicalId = doc.canonicalId ?? normalizedWebsite.canonicalId;

    const output: ApiResultItem[] = [];
    for (const slot of activeSlots) {
      const url = item[slot];
      const matched = matchRenditionByUrl(doc.renditions, url);
      if (!matched) continue;
      const audioEvidence = buildZdfAudioEvidence(
        matched.audioLanguage,
        matched.audioDescription,
        matched.signLanguage,
        url,
        canonicalId
      );
      output.push({
        ...item,
        url_video_hd: slot === "url_video_hd" ? url : "",
        url_video: slot === "url_video" ? url : "",
        url_video_low: slot === "url_video_low" ? url : "",
        ...(matched.audioLanguage !== null ? { audioLanguage: matched.audioLanguage } : {}),
        ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
        ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
        ...(subtitleTracks.length > 0 ? { sourceSubtitleTracks: subtitleTracks } : {}),
        ...(doc.audioTracks.length > 0 ? { sourceAudioTracks: doc.audioTracks } : {}),
        originalVersion: matched.originalVersion,
        ...(matched.audioDescription ? { audioDescription: true } : {}),
        ...(matched.signLanguage ? { signLanguage: true } : {}),
        ...(matched.clearSpeech ? { clearSpeech: true } : {}),
        ...(matched.width && matched.height
          ? { sourceVideoDimensions: [{ url, width: matched.width, height: matched.height }] }
          : {}),
        ...(matched.bandwidthBps ? { bandwidthBps: matched.bandwidthBps } : {}),
        sourceAvailability: doc.availability,
        ...(audioEvidence ? { sourceAudioEvidence: audioEvidence } : {}),
      });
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
