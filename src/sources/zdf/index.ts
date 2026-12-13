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
  zdfAudioEditionStem,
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

type ZdfRenditionMatch =
  | { status: "matched"; rendition: ZdfMediaRendition; exactUrl: boolean }
  | { status: "conflict" }
  | { status: "none" };

function matchRenditionByUrl(renditions: ZdfMediaRendition[], url: string): ZdfRenditionMatch {
  const targetId = stableUrlIdentity(url);
  const exactMatches = renditions.filter((entry) => stableUrlIdentity(entry.url) === targetId);
  if (exactMatches.length > 0) {
    // Fail closed on conflicting audio editions for the exact same media URL.
    const distinctKinds = new Set(
      exactMatches.map((m) => `${m.audioLanguage ?? ""}:${m.audioKind}`)
    );
    return distinctKinds.size === 1
      ? { status: "matched", rendition: exactMatches[0], exactUrl: true }
      : { status: "conflict" };
  }

  // Filmliste lists ZDF SmartTV progressive profiles (`_6660k_p37v17.mp4`) while PTMD lists
  // web profiles (`_6628k_p61v17.mp4`). Match by canonical asset + audio-channel stem (`_a1a2`,
  // `_a3a4`, `_a5a6`) for edition metadata ONLY, nulling dimensions/bitrate so MP4 probing
  // measures the real target file and cross-checks its language track.
  const targetStem = zdfAudioEditionStem(url);
  if (!targetStem) return { status: "none" };
  const stemMatches = renditions.filter(
    (entry) => entry.protocol === "mp4" && zdfAudioEditionStem(entry.url) === targetStem
  );
  if (stemMatches.length === 0) return { status: "none" };
  const distinctKinds = new Set(stemMatches.map((m) => `${m.audioLanguage ?? ""}:${m.audioKind}`));
  if (distinctKinds.size !== 1) return { status: "conflict" };
  return {
    status: "matched",
    rendition: { ...stemMatches[0], width: null, height: null, bandwidthBps: null },
    exactUrl: false,
  };
}

function pickBestDocumentRendition(
  doc: ZdfDocumentData,
  urls: string[]
): { rendition: ZdfMediaRendition; exactUrl: boolean } | null {
  for (const url of urls) {
    const match = matchRenditionByUrl(doc.renditions, url);
    if (match.status === "matched") {
      return { rendition: match.rendition, exactUrl: match.exactUrl };
    }
    if (match.status === "conflict") return null;
  }
  // Never borrow an unrelated standard German rendition for an unmatched URL (e.g. OV/AD MP4).
  return null;
}

function buildEffectiveZdfAvailability(doc: ZdfDocumentData | null, urls: string[]) {
  if (!doc) return undefined;
  const beginsSec = doc.availableFrom ? doc.availableFrom.getTime() / 1000 : null;
  const endsSec = doc.availableUntil ? doc.availableUntil.getTime() / 1000 : null;
  if (beginsSec === null && endsSec === null) {
    return doc.availability.state === "declared_rights" ? doc.availability : undefined;
  }
  const combinedUrls = [...doc.renditions.map((r) => r.url), ...urls];
  return buildZdfAvailability(beginsSec, endsSec, combinedUrls, Date.now() / 1000);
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
    const budget = ctx.budget ?? new HttpRequestBudget(10, ctx.timeoutMs ?? 5_000);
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

      // Probe progressive MP4 headers when dimensions or language are missing, or when
      // a SmartTV/Web profile stem match needs independent MP4 dimension & language verification.
      const needsMp4Probe =
        !width || !height || !audioLanguage || (docMatch !== null && !docMatch.exactUrl);
      if (needsMp4Probe && primaryUrl && isProbeableMp4(primaryUrl)) {
        try {
          const probed = await probeMp4MediaFacts(primaryUrl, budget, true, undefined, ctx.signal);
          if (!width || !height) {
            width = probed.videoDimensions?.width ?? width;
            height = probed.videoDimensions?.height ?? height;
          }
          if (!audioLanguage && probed.audioLanguage) {
            audioLanguage = probed.audioLanguage;
          } else if (
            docMatch &&
            !docMatch.exactUrl &&
            audioLanguage &&
            probed.audioLanguage &&
            audioLanguage !== probed.audioLanguage
          ) {
            // Fail closed if stem-matched PTMD language conflicts with the actual MP4 track.
            audioLanguage = null;
          }
        } catch {
          /* Keep Stage-1 facts even when range probe fails. */
        }
      }

      const bandwidthBps = docRendition?.bandwidthBps ?? hlsFacts?.bandwidthBps ?? null;
      const videoDimensions =
        width && height && primaryUrl ? [{ url: primaryUrl, width, height }] : undefined;

      // Preserve page-declared expiry and include Filmliste URLs alongside PTMD URLs.
      const effectiveAvailability = buildEffectiveZdfAvailability(doc, urls);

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

    const budget = ctx.budget ?? new HttpRequestBudget(12, ctx.timeoutMs ?? 5_000);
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

    const subtitleTracks = mergeSubtitleTracks(
      doc?.subtitleTracks ?? [],
      fallbackCatalogueSubtitle(item)
    );
    const subtitleLanguages = subtitleLanguageCodes(subtitleTracks);
    const canonicalId = doc?.canonicalId ?? normalizedWebsite.canonicalId;
    const slotUrls = activeSlots.map((slot) => item[slot]);
    const effectiveAvailability = buildEffectiveZdfAvailability(doc, slotUrls);

    const output: ApiResultItem[] = [];
    let anySlotVerified = false;
    // Process in HD -> SD -> low order so the highest-quality rendition always gets probe budget first.
    for (const slot of activeSlots) {
      const url = item[slot];
      const match = doc ? matchRenditionByUrl(doc.renditions, url) : { status: "none" as const };
      if (match.status === "conflict") continue;

      const matched = match.status === "matched" ? match.rendition : null;
      const exactUrl = match.status === "matched" && match.exactUrl;

      let audioLanguage = matched?.audioLanguage ?? null;
      const originalVersion = matched?.originalVersion ?? item.originalVersion ?? false;
      const audioDescription = matched?.audioDescription ?? item.audioDescription ?? false;
      const signLanguage = matched?.signLanguage ?? item.signLanguage ?? false;
      const clearSpeech = matched?.clearSpeech ?? item.clearSpeech ?? false;
      let width = matched?.width ?? null;
      let height = matched?.height ?? null;

      const needsMp4Probe = !width || !height || !audioLanguage || (matched !== null && !exactUrl);
      if (needsMp4Probe && isProbeableMp4(url) && budget.remainingAttempts >= 2) {
        try {
          const probed = await probeMp4MediaFacts(url, budget, true, undefined, ctx.signal);
          if (!width || !height) {
            width = probed.videoDimensions?.width ?? width;
            height = probed.videoDimensions?.height ?? height;
          }
          if (!audioLanguage && probed.audioLanguage) {
            audioLanguage = probed.audioLanguage;
          } else if (
            matched &&
            !exactUrl &&
            audioLanguage &&
            probed.audioLanguage &&
            audioLanguage !== probed.audioLanguage
          ) {
            audioLanguage = null;
          }
        } catch {
          /* Keep Stage-1 facts or neutral slot when MP4 range probe fails. */
        }
      }

      if (matched || audioLanguage !== null || (width !== null && height !== null)) {
        anySlotVerified = true;
      }

      const audioEvidence = buildZdfAudioEvidence(
        audioLanguage,
        audioDescription,
        signLanguage,
        url,
        canonicalId
      );
      output.push({
        ...item,
        url_video_hd: slot === "url_video_hd" ? url : "",
        url_video: slot === "url_video" ? url : "",
        url_video_low: slot === "url_video_low" ? url : "",
        ...(audioLanguage !== null ? { audioLanguage } : {}),
        ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
        ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
        ...(subtitleTracks.length > 0 ? { sourceSubtitleTracks: subtitleTracks } : {}),
        ...(doc && doc.audioTracks.length > 0 ? { sourceAudioTracks: doc.audioTracks } : {}),
        originalVersion,
        ...(audioDescription ? { audioDescription: true } : {}),
        ...(signLanguage ? { signLanguage: true } : {}),
        ...(clearSpeech ? { clearSpeech: true } : {}),
        ...(width && height ? { sourceVideoDimensions: [{ url, width, height }] } : {}),
        ...(matched?.bandwidthBps ? { bandwidthBps: matched.bandwidthBps } : {}),
        ...(effectiveAvailability ? { sourceAvailability: effectiveAvailability } : {}),
        ...(audioEvidence ? { sourceAudioEvidence: audioEvidence } : {}),
      });
    }

    if (!anySlotVerified && !doc?.availableUntil) {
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
