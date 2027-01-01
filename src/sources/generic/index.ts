import { readBoundedProviderText } from "@/lib/bounded-provider-json";
import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { parseHlsMasterManifest } from "@/lib/hls-manifest";
import { assertPublicHostnameResolves, isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { classifyLanguageEdition } from "@/lib/language-editions";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_1, normalizeLanguageIso639_2 } from "@/lib/languages";
import { isProbeableMp4, probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import { resolveStreamingProxyUrl } from "@/lib/proxy-routing";
import { getStreamHeight } from "@/lib/stream-url";
import type { ApiResultItem } from "@/types";
import { getStoredEnrichment } from "../enrichment-store";
import { classifyHlsAudioTrack } from "../hls-audio-classify";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  inferDirectSubtitleFormat,
  type ResolvedStream,
  type SourceAudioTrack,
  type SourceEnrichmentContext,
  type SourceFacts,
  type SourceModule,
  type SourceSubtitleTrack,
} from "../types";

const MAX_GENERIC_HLS_BYTES = 1024 * 1024;

function isSafeGenericHttpsUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !isPrivateOrLoopbackHostname(url.hostname)
    );
  } catch {
    return false;
  }
}

function isGenericHlsUrl(raw: string): boolean {
  if (!isSafeGenericHttpsUrl(raw)) return false;
  return /\.m3u8$/i.test(new URL(raw).pathname);
}

function extractCatalogueSubtitle(item: ApiResultItem): SourceSubtitleTrack[] {
  const url = item.url_subtitle?.trim();
  if (!url || !isSafeGenericHttpsUrl(url)) return [];
  const isHls = /\.m3u8$/i.test(new URL(url).pathname);
  return [
    {
      url,
      language: "deu",
      format: isHls ? "hls" : inferDirectSubtitleFormat(url),
    },
  ];
}

async function inspectGenericHls(
  masterUrl: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal,
  proxyUrl?: string | null,
  maximumHeight?: number
) {
  if (!proxyUrl) await assertPublicHostnameResolves(masterUrl);
  const response = await fetchWithRetry(
    masterUrl,
    { redirect: "error", ...(signal ? { signal } : {}) },
    { requestBudget: budget, maxRetries: 0, ...(proxyUrl ? { proxyUrl } : {}) }
  );
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const text = await readBoundedProviderText(
    response,
    budget.deadlineAt,
    MAX_GENERIC_HLS_BYTES,
    signal
  );
  const manifest = parseHlsMasterManifest(text, masterUrl);
  if (manifest.variants.length === 0 && manifest.audioTracks.length === 0) return null;

  const eligibleVariants = manifest.variants
    .filter(
      (variant) =>
        maximumHeight === undefined || variant.height === null || variant.height <= maximumHeight
    )
    .sort(
      (a, b) =>
        (b.height ?? 0) - (a.height ?? 0) ||
        (b.width ?? 0) - (a.width ?? 0) ||
        (b.bandwidth ?? 0) - (a.bandwidth ?? 0) ||
        a.uri.localeCompare(b.uri)
    );
  const bestVariant = eligibleVariants[0] ?? manifest.variants[0] ?? null;

  const classifiedAudio = manifest.audioTracks.map(classifyHlsAudioTrack);
  const audioTracks: SourceAudioTrack[] = classifiedAudio.map((entry) => ({
    language: entry.languageIso2 ?? entry.language ?? "und",
    kind: entry.kind,
    ...(entry.track.name ? { label: entry.track.name } : {}),
    ...(entry.track.uri ? { url: entry.track.uri } : {}),
  }));
  const germanEligible = classifiedAudio.filter(
    (entry) =>
      isGermanLanguageCode(entry.language) && !entry.audioDescription && !entry.signLanguage
  );
  const germanStd = germanEligible.filter((entry) => !entry.clearSpeech);
  const chosen =
    germanStd[0] ??
    germanEligible[0] ??
    classifiedAudio.find((entry) => !entry.audioDescription && !entry.signLanguage) ??
    classifiedAudio[0] ??
    null;

  const secondaryCandidate =
    chosen &&
    isGermanLanguageCode(chosen.language) &&
    !chosen.audioDescription &&
    !chosen.signLanguage
      ? classifiedAudio.find(
          (entry) =>
            Boolean(entry.track.uri) &&
            !entry.audioDescription &&
            !entry.signLanguage &&
            entry.language !== null &&
            !isGermanLanguageCode(entry.language) &&
            entry.track.uri !== chosen.track.uri
        )
      : undefined;

  const subtitleTracks: SourceSubtitleTrack[] = [];
  const subtitleLangs = new Set<string>();
  const seenSubUris = new Set<string>();
  for (const sub of manifest.subtitleTracks) {
    const iso1 = sub.language ? normalizeLanguageIso639_1(sub.language) : null;
    if (iso1 && iso1 !== "und" && iso1 !== "multi") subtitleLangs.add(iso1);
    const hearingImpaired =
      sub.transcribesSpokenDialog ||
      sub.describesMusicAndSound ||
      /hoh|sdh|h[öo]rgesch[äa]digt/i.test(sub.name);
    if (sub.uri && !seenSubUris.has(sub.uri)) {
      seenSubUris.add(sub.uri);
      subtitleTracks.push({
        url: sub.uri,
        language: (iso1 ? normalizeLanguageIso639_2(iso1) : null) ?? "und",
        format: "hls",
        ...(hearingImpaired ? { hearingImpaired: true } : {}),
        ...(sub.forced ? { forced: true } : {}),
        ...(sub.name ? { label: sub.name } : {}),
      });
    }
  }

  return {
    videoUrl: bestVariant?.uri ?? null,
    ...(chosen?.track.uri ? { audioUrl: chosen.track.uri } : {}),
    ...(secondaryCandidate?.track.uri && secondaryCandidate.languageIso2
      ? {
          secondaryAudio: {
            url: secondaryCandidate.track.uri,
            language: secondaryCandidate.languageIso2,
            ...(secondaryCandidate.track.name ? { title: secondaryCandidate.track.name } : {}),
          },
        }
      : {}),
    width: bestVariant?.width ?? null,
    height: bestVariant?.height ?? null,
    bandwidthBps: bestVariant ? (bestVariant.averageBandwidth ?? bestVariant.bandwidth) : null,
    hasExplicitAudio: classifiedAudio.length > 0,
    audioLanguage: chosen?.language ?? null,
    originalVersion: chosen?.originalVersion ?? false,
    audioDescription: chosen?.audioDescription ?? false,
    signLanguage: chosen?.signLanguage ?? false,
    clearSpeech: chosen?.clearSpeech ?? false,
    audioTracks,
    subtitleTracks,
    subtitleLanguages: [...subtitleLangs],
  };
}

/**
 * Fallback source module for generic broadcasters (KiKA, Phoenix, regional ARD, DW, etc.).
 * Combines bounded MP4 header probing (audio language + video dimensions), RFC-8216 HLS
 * master inspection, direct catalogue subtitles, and title-based accessibility classification.
 */
export const genericSource: SourceModule = {
  id: "generic",
  displayName: "Generic",
  name: "Mediathek Generic",
  description: "KiKA, Phoenix und weitere generische Mediathek-Sender (MP4- & HLS-Probing)",
  supportsStreaming: true,
  enrichmentProfile: {
    ...DEFAULT_HTTP_ENRICHMENT_PROFILE,
    fallbackToGeneric: false,
  },
  matches(_item: ApiResultItem): boolean {
    return true;
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    const urls = [item.url_video_hd, item.url_video, item.url_video_low].filter(Boolean);
    const budget = ctx.budget ?? new HttpRequestBudget(6, ctx.timeoutMs ?? 4_000);
    const titleEdition = classifyLanguageEdition(item);
    const directSubtitles = extractCatalogueSubtitle(item);

    const mp4Target = urls.find((url) => isProbeableMp4(url));
    if (mp4Target) {
      const proxyUrl = await resolveStreamingProxyUrl(undefined, mp4Target);
      let facts: Awaited<ReturnType<typeof probeMp4MediaFacts>> | null = null;
      try {
        facts = await probeMp4MediaFacts(
          mp4Target,
          budget,
          true,
          undefined,
          ctx.signal,
          undefined,
          proxyUrl
        );
      } catch {
        facts = null;
      }
      const dim = facts?.videoDimensions ?? null;
      const audioLanguage = facts?.audioLanguage ?? item.audioLanguage ?? null;
      if (audioLanguage || dim) {
        const extraPayload: Record<string, unknown> = {};
        if (directSubtitles.length > 0) extraPayload.subtitleTracks = directSubtitles;
        return {
          sourceModule: "generic",
          audioLanguage,
          ...(directSubtitles.length > 0
            ? { subtitleLanguage: "de", subtitleLanguages: ["de"], subtitleTracks: directSubtitles }
            : {}),
          originalVersion: item.originalVersion ?? titleEdition.originalVersion,
          audioDescription: item.audioDescription ?? titleEdition.audioDescription,
          signLanguage: item.signLanguage ?? titleEdition.signLanguage,
          clearSpeech: item.clearSpeech ?? titleEdition.clearSpeech,
          width: dim?.width ?? null,
          height: dim?.height ?? null,
          ...(dim ? { videoDimensions: [{ url: mp4Target, ...dim }] } : {}),
          ...(Object.keys(extraPayload).length > 0
            ? { extraJson: JSON.stringify(extraPayload) }
            : {}),
          status: "ok",
        };
      }
    }

    const hlsTarget = urls.find((url) => isGenericHlsUrl(url));
    if (hlsTarget) {
      const proxyUrl = await resolveStreamingProxyUrl(undefined, hlsTarget);
      let hls: Awaited<ReturnType<typeof inspectGenericHls>> = null;
      try {
        hls = await inspectGenericHls(hlsTarget, budget, ctx.signal, proxyUrl);
      } catch {
        hls = null;
      }
      if (hls) {
        const subtitleTracks = [...directSubtitles];
        const seenSubKeys = new Set(
          directSubtitles.map(
            (t) => `${t.language}:${Boolean(t.hearingImpaired)}:${Boolean(t.forced)}`
          )
        );
        for (const sub of hls.subtitleTracks) {
          const key = `${sub.language}:${Boolean(sub.hearingImpaired)}:${Boolean(sub.forced)}`;
          if (seenSubKeys.has(key)) continue;
          seenSubKeys.add(key);
          subtitleTracks.push(sub);
          if (subtitleTracks.length >= 6) break;
        }
        const subtitleLangSet = new Set<string>(hls.subtitleLanguages);
        if (directSubtitles.length > 0) subtitleLangSet.add("de");
        const subtitleLanguages = [...subtitleLangSet];

        const audioLanguage = hls.hasExplicitAudio
          ? hls.audioLanguage
          : (item.audioLanguage ?? null);
        const originalVersion = hls.hasExplicitAudio
          ? hls.originalVersion
          : (item.originalVersion ?? titleEdition.originalVersion);
        const audioDescription = Boolean(hls.audioDescription || titleEdition.audioDescription);
        const signLanguage = Boolean(hls.signLanguage || titleEdition.signLanguage);
        const clearSpeech = Boolean(hls.clearSpeech || titleEdition.clearSpeech);
        const hasFact = Boolean(
          audioLanguage ||
          (hls.width && hls.height) ||
          subtitleTracks.length > 0 ||
          originalVersion ||
          audioDescription ||
          signLanguage ||
          clearSpeech
        );
        if (!hasFact) return null;

        const extraPayload: Record<string, unknown> = {};
        if (hls.bandwidthBps && hls.bandwidthBps > 0) extraPayload.bandwidthBps = hls.bandwidthBps;
        if (subtitleTracks.length > 0) extraPayload.subtitleTracks = subtitleTracks;
        if (hls.audioTracks.length > 0) extraPayload.audioTracks = hls.audioTracks;

        return {
          sourceModule: "generic",
          audioLanguage,
          ...(subtitleLanguages[0] ? { subtitleLanguage: subtitleLanguages[0] } : {}),
          ...(subtitleLanguages.length > 0 ? { subtitleLanguages } : {}),
          ...(subtitleTracks.length > 0 ? { subtitleTracks } : {}),
          ...(hls.audioTracks.length > 0 ? { audioTracks: hls.audioTracks } : {}),
          originalVersion,
          audioDescription,
          signLanguage,
          clearSpeech,
          width: hls.width,
          height: hls.height,
          ...(hls.width && hls.height
            ? { videoDimensions: [{ url: hlsTarget, width: hls.width, height: hls.height }] }
            : {}),
          ...(Object.keys(extraPayload).length > 0
            ? { extraJson: JSON.stringify(extraPayload) }
            : {}),
          status: "ok",
        };
      }
    }

    if (directSubtitles.length > 0) {
      return {
        sourceModule: "generic",
        audioLanguage: item.audioLanguage ?? null,
        subtitleLanguage: "de",
        subtitleLanguages: ["de"],
        subtitleTracks: directSubtitles,
        originalVersion: item.originalVersion ?? titleEdition.originalVersion,
        audioDescription: item.audioDescription ?? titleEdition.audioDescription,
        signLanguage: item.signLanguage ?? titleEdition.signLanguage,
        clearSpeech: item.clearSpeech ?? titleEdition.clearSpeech,
        width: null,
        height: null,
        extraJson: JSON.stringify({ subtitleTracks: directSubtitles }),
        status: "ok",
      };
    }

    return null;
  },
  async resolveStream(url, ctx): Promise<ResolvedStream | null> {
    const hashHeight = getStreamHeight(url);
    const cleanUrl = hashHeight !== undefined ? url.split("#")[0] : url;
    if (!isGenericHlsUrl(cleanUrl)) return null;
    // Strictly require a verified `generic` enrichment row so generic never hijacks
    // disabled, DRM-blocked, or unavailable URLs owned by dedicated broadcaster modules.
    const stored = await getStoredEnrichment(cleanUrl);
    if (!stored || stored.sourceModule !== "generic" || stored.status !== "ok") return null;
    const budget = ctx.budget ?? new HttpRequestBudget(4, ctx.timeoutMs ?? 5_000);
    const proxyUrl = await resolveStreamingProxyUrl(undefined, cleanUrl);
    const inspected = await inspectGenericHls(
      cleanUrl,
      budget,
      ctx.signal,
      proxyUrl,
      ctx.maxHeight ?? hashHeight
    );
    if (!inspected?.videoUrl) return null;
    return {
      videoUrl: inspected.videoUrl,
      ...(inspected.audioUrl ? { audioUrl: inspected.audioUrl } : {}),
      ...(inspected.secondaryAudio ? { secondaryAudio: inspected.secondaryAudio } : {}),
      ...(inspected.subtitleTracks.length > 0 ? { subtitleTracks: inspected.subtitleTracks } : {}),
      ...(inspected.audioLanguage ? { language: inspected.audioLanguage } : {}),
      ...(inspected.width !== null ? { width: inspected.width } : {}),
      ...(inspected.height !== null ? { height: inspected.height } : {}),
      originalVersion: inspected.originalVersion,
      clearSpeech: inspected.clearSpeech,
    };
  },
  async isEnabled() {
    return true;
  },
  async getStatus() {
    return { enabled: true, healthy: true };
  },
};
