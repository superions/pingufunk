import { readBoundedProviderText } from "@/lib/bounded-provider-json";
import { fetchWithRetry, type HttpRequestBudget } from "@/lib/fetch-retry";
import { parseHlsCodecsToSourceMediaCodecs, parseHlsMasterManifest } from "@/lib/hls-manifest";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_1 } from "@/lib/languages";
import { isProbeableBroadcasterHls } from "@/lib/mp4-audio-language";
import {
  classifyHlsAudioTrack,
  inferLanguageFromName,
  normalizeTrackLang2,
  type ClassifiedHlsAudio,
} from "../hls-audio-classify";
import {
  inferDirectSubtitleFormat,
  type SourceAudioTrack,
  type SourceMediaCodecs,
  type SourceSubtitleTrack,
} from "../types";

export interface GenericHlsFacts {
  audioLanguage: string | null;
  width: number | null;
  height: number | null;
  bandwidthBps: number | null;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  audioTracks: SourceAudioTrack[];
  subtitleTracks: SourceSubtitleTrack[];
  subtitleLanguages: string[];
  mediaCodecs?: SourceMediaCodecs;
}

function rankAudioTrack(a: ClassifiedHlsAudio, b: ClassifiedHlsAudio): number {
  const defDiff = (a.track.isDefault ? 0 : 1) - (b.track.isDefault ? 0 : 1);
  if (defDiff !== 0) return defDiff;
  const autoDiff = (a.track.autoSelect ? 0 : 1) - (b.track.autoSelect ? 0 : 1);
  if (autoDiff !== 0) return autoDiff;
  return (a.track.uri ?? "").localeCompare(b.track.uri ?? "");
}

/**
 * Bounded RFC-8216 HLS master-manifest enrichment for allowlisted public-broadcaster HLS URLs
 * handled by `genericSource` (KiKA, Phoenix, Funk, DW, regional streams).
 */
export async function probeGenericBroadcasterHls(
  masterUrl: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<GenericHlsFacts | null> {
  if (!isProbeableBroadcasterHls(masterUrl)) return null;
  if (signal?.aborted || budget.remainingAttempts <= 0 || Date.now() >= budget.deadlineAt) {
    return null;
  }

  let response: Response;
  try {
    response = await fetchWithRetry(
      masterUrl,
      { signal, redirect: "error" },
      { requestBudget: budget, maxRetries: 0 }
    );
  } catch {
    return null;
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return null;
  }

  let text: string;
  try {
    text = await readBoundedProviderText(response, budget.deadlineAt, 512 * 1024, signal);
  } catch {
    return null;
  }

  let manifest;
  try {
    manifest = parseHlsMasterManifest(text, masterUrl);
  } catch {
    return null;
  }
  if (manifest.variants.length === 0 && manifest.audioTracks.length === 0) return null;

  const classifiedAudio = manifest.audioTracks.map(classifyHlsAudioTrack);
  const audioTracks: SourceAudioTrack[] = classifiedAudio.map((entry) => ({
    language: entry.languageIso2 ?? entry.language ?? "und",
    kind: entry.kind,
    ...(entry.track.name ? { label: entry.track.name } : {}),
    ...(entry.track.uri ? { url: entry.track.uri } : {}),
    ...(entry.track.channels ? { channels: entry.track.channels } : {}),
  }));

  const germanEligible = classifiedAudio.filter(
    (entry) =>
      isGermanLanguageCode(entry.language) && !entry.audioDescription && !entry.signLanguage
  );
  const germanStandard = germanEligible.filter((entry) => !entry.clearSpeech);
  const primaryPool = germanStandard.length > 0 ? germanStandard : germanEligible;
  const fallbackPool = classifiedAudio.filter((e) => !e.audioDescription && !e.signLanguage);
  const chosenAudio =
    primaryPool.length > 0
      ? [...primaryPool].sort(rankAudioTrack)[0]
      : fallbackPool.length > 0
        ? [...fallbackPool].sort(rankAudioTrack)[0]
        : classifiedAudio.length > 0
          ? [...classifiedAudio].sort(rankAudioTrack)[0]
          : null;

  const subtitleTracks: SourceSubtitleTrack[] = [];
  const subtitleLangs = new Set<string>();
  const seenSubs = new Set<string>();
  for (const track of manifest.subtitleTracks) {
    const langIso2 =
      normalizeTrackLang2(track.language) ??
      normalizeTrackLang2(inferLanguageFromName(track.name)) ??
      "deu";
    const langIso1 = normalizeLanguageIso639_1(langIso2);
    if (langIso1 && langIso1 !== "und" && langIso1 !== "multi") subtitleLangs.add(langIso1);
    if (!track.uri || seenSubs.has(track.uri)) continue;
    seenSubs.add(track.uri);
    const isHlsSub = /\.m3u8(?:$|\?)/i.test(track.uri);
    subtitleTracks.push({
      url: track.uri,
      language: langIso2,
      format: isHlsSub ? "hls" : inferDirectSubtitleFormat(track.uri),
      ...(track.describesMusicAndSound ? { hearingImpaired: true } : {}),
      ...(track.forced ? { forced: true } : {}),
      ...(track.name ? { label: track.name } : {}),
    });
  }

  const bestVariant = [...manifest.variants].sort((a, b) => {
    const hDiff = (b.height ?? 0) - (a.height ?? 0);
    if (hDiff !== 0) return hDiff;
    const wDiff = (b.width ?? 0) - (a.width ?? 0);
    if (wDiff !== 0) return wDiff;
    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
  })[0];

  const mediaCodecs = parseHlsCodecsToSourceMediaCodecs(
    bestVariant?.codecs,
    chosenAudio?.track.channels
  );

  return {
    audioLanguage: chosenAudio?.language ?? null,
    width: bestVariant?.width ?? null,
    height: bestVariant?.height ?? null,
    bandwidthBps: bestVariant?.averageBandwidth ?? bestVariant?.bandwidth ?? null,
    originalVersion: chosenAudio?.originalVersion ?? false,
    audioDescription: chosenAudio?.audioDescription ?? false,
    signLanguage: chosenAudio?.signLanguage ?? false,
    clearSpeech: chosenAudio?.clearSpeech ?? false,
    audioTracks,
    subtitleTracks,
    subtitleLanguages: [...subtitleLangs],
    ...(mediaCodecs ? { mediaCodecs } : {}),
  };
}
