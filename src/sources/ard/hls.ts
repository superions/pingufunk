import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { assertPublicHostnameResolves } from "@/lib/ip-safety";
import { readBoundedProviderText } from "@/lib/bounded-provider-json";
import { parseHlsMasterManifest, type HlsMediaTrack } from "@/lib/hls-manifest";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_1 } from "@/lib/languages";
import { getStreamHeight } from "@/lib/stream-url";
import type { SourceAudioKind, SourceAudioTrack, SourceSubtitleTrack } from "../types";
import {
  inferSubtitleFormat,
  isArdHlsUrl,
  isHearingImpairedKind,
  normalizeArdLanguage,
  normalizeTrackLang2,
} from "./media";

export interface ArdHlsResolution {
  videoUrl: string;
  audioUrl?: string;
  language: string | null;
  width: number | null;
  height: number | null;
  bandwidthBps: number | null;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  secondaryAudio?: {
    url: string;
    language: string;
    title?: string;
  };
  subtitleTracks: SourceSubtitleTrack[];
  subtitleLanguages: string[];
  audioTracks: SourceAudioTrack[];
}

interface ClassifiedHlsAudio {
  track: HlsMediaTrack;
  language: string | null;
  languageIso2: string | null;
  kind: SourceAudioKind;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
}

function inferLanguageFromName(name: string): string | null {
  const lower = name.toLowerCase();
  if (/\b(?:deutsch|german)\b/.test(lower)) return "de";
  if (/\b(?:englisch|english)\b/.test(lower)) return "en";
  if (/\b(?:franz[öo]sisch|french|fran[çc]ais)\b/.test(lower)) return "fr";
  if (/\b(?:spanisch|spanish|espa[ñn]ol)\b/.test(lower)) return "es";
  if (/\b(?:italienisch|italian|italiano)\b/.test(lower)) return "it";
  return null;
}

function classifyHlsAudioTrack(track: HlsMediaTrack): ClassifiedHlsAudio {
  const combined = `${track.name} ${track.characteristics.join(" ")} ${track.uri ?? ""}`;
  const audioDescription =
    track.describesVideo ||
    /\b(?:audiodeskription|h[öo]rfilm|h[öo]rfassung)\b|(?:^|[._-])ad(?:[._-]|$)/i.test(combined);
  const signLanguage =
    /\b(?:geb[äa]rdensprache|gebaerdensprache)\b|(?:^|[._-])dgs(?:[._-]|$)/i.test(combined);
  const clearSpeech =
    track.enhancesSpeech || /\b(?:klare\s+sprache|clear\s*speech)\b/i.test(combined);

  const declaredLang = normalizeArdLanguage(track.language);
  const language = declaredLang ?? inferLanguageFromName(track.name);
  const languageIso2 = normalizeTrackLang2(language ?? track.language);

  const hasOvName = /\b(?:originalton|originalfassung|originalversion|ov|omu)\b/i.test(track.name);
  const isGerman = isGermanLanguageCode(language);
  const originalVersion =
    !audioDescription && !signLanguage && !isGerman && (hasOvName || language !== null);

  let kind: SourceAudioKind = "standard";
  if (audioDescription) kind = "audio-description";
  else if (signLanguage) kind = "sign-language";
  else if (clearSpeech) kind = "clear-speech";
  else if (originalVersion) kind = "original";

  return {
    track,
    language,
    languageIso2,
    kind,
    originalVersion,
    audioDescription,
    signLanguage,
    clearSpeech,
  };
}

/**
 * Inspect an ARD HLS master playlist using the shared RFC-8216 parser.
 * Separates Standard German, Clear Speech, AD, DGS, and Original Audio cleanly.
 */
function inspectArdHlsManifest(
  text: string,
  masterUrl: string,
  maximumHeight?: number
): ArdHlsResolution | null {
  if (!isArdHlsUrl(masterUrl)) return null;
  const manifest = parseHlsMasterManifest(text, masterUrl);
  if (manifest.variants.length === 0 && manifest.audioTracks.length === 0) return null;

  const classifiedAudio = manifest.audioTracks.map(classifyHlsAudioTrack);
  const audioTracks: SourceAudioTrack[] = classifiedAudio.map((entry) => ({
    language: entry.languageIso2 ?? entry.language ?? "und",
    kind: entry.kind,
    ...(entry.track.name ? { label: entry.track.name } : {}),
    ...(entry.track.uri ? { url: entry.track.uri } : {}),
  }));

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
    const hearingImpaired = track.describesMusicAndSound || isHearingImpairedKind(track.name);
    subtitleTracks.push({
      url: track.uri,
      language: langIso2,
      format: isArdHlsUrl(track.uri) ? "hls" : inferSubtitleFormat(null, track.uri),
      ...(hearingImpaired ? { hearingImpaired: true } : {}),
      ...(track.forced ? { forced: true } : {}),
      ...(track.name ? { label: track.name } : {}),
    });
  }

  const germanEligible = classifiedAudio.filter(
    (entry) =>
      isGermanLanguageCode(entry.language) && !entry.audioDescription && !entry.signLanguage
  );
  const germanStandard = germanEligible.filter((entry) => !entry.clearSpeech);
  const primaryPool = germanStandard.length > 0 ? germanStandard : germanEligible;

  const rankTrack = (a: ClassifiedHlsAudio, b: ClassifiedHlsAudio) => {
    const defDiff = (a.track.isDefault ? 0 : 1) - (b.track.isDefault ? 0 : 1);
    if (defDiff !== 0) return defDiff;
    const autoDiff = (a.track.autoSelect ? 0 : 1) - (b.track.autoSelect ? 0 : 1);
    if (autoDiff !== 0) return autoDiff;
    return (a.track.uri ?? "").localeCompare(b.track.uri ?? "");
  };

  let chosenAudio: ClassifiedHlsAudio | null = null;
  if (primaryPool.length > 0) {
    chosenAudio = [...primaryPool].sort(rankTrack)[0];
  } else {
    const nonAd = classifiedAudio.filter((entry) => !entry.audioDescription && !entry.signLanguage);
    const fallbackPool = nonAd.length > 0 ? nonAd : classifiedAudio;
    chosenAudio = fallbackPool.length > 0 ? [...fallbackPool].sort(rankTrack)[0] : null;
  }

  const secondaryCandidate = classifiedAudio
    .filter(
      (entry) =>
        Boolean(entry.track.uri) &&
        !entry.audioDescription &&
        !entry.signLanguage &&
        entry.language !== null &&
        !isGermanLanguageCode(entry.language) &&
        entry.track.uri !== chosenAudio?.track.uri
    )
    .sort(rankTrack)[0];

  const matchingGroups = new Set<string>();
  if (chosenAudio) {
    for (const entry of primaryPool.length > 0 ? primaryPool : [chosenAudio]) {
      if (
        (chosenAudio.track.uri && entry.track.uri === chosenAudio.track.uri) ||
        entry.track.groupId === chosenAudio.track.groupId
      ) {
        if (entry.track.groupId) matchingGroups.add(entry.track.groupId);
      }
    }
  }

  const eligibleVariants = manifest.variants
    .filter((variant) => {
      if (
        variant.audioGroupId &&
        matchingGroups.size > 0 &&
        !matchingGroups.has(variant.audioGroupId)
      ) {
        return false;
      }
      if (
        maximumHeight !== undefined &&
        variant.height !== null &&
        variant.height > maximumHeight
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const hDiff = (b.height ?? 0) - (a.height ?? 0);
      if (hDiff !== 0) return hDiff;
      const wDiff = (b.width ?? 0) - (a.width ?? 0);
      if (wDiff !== 0) return wDiff;
      const bwDiff = (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
      if (bwDiff !== 0) return bwDiff;
      return a.uri.localeCompare(b.uri);
    });

  const bestVariant = eligibleVariants[0] ?? manifest.variants[0];
  if (!bestVariant) return null;

  return {
    videoUrl: bestVariant.uri,
    ...(chosenAudio?.track.uri ? { audioUrl: chosenAudio.track.uri } : {}),
    language: chosenAudio?.language ?? null,
    width: bestVariant.width,
    height: bestVariant.height,
    bandwidthBps: bestVariant.averageBandwidth ?? bestVariant.bandwidth,
    originalVersion: chosenAudio?.originalVersion ?? false,
    audioDescription: chosenAudio?.audioDescription ?? false,
    signLanguage: chosenAudio?.signLanguage ?? false,
    clearSpeech: chosenAudio?.clearSpeech ?? false,
    ...(secondaryCandidate?.track.uri && secondaryCandidate.languageIso2
      ? {
          secondaryAudio: {
            url: secondaryCandidate.track.uri,
            language: secondaryCandidate.languageIso2,
            ...(secondaryCandidate.track.name ? { title: secondaryCandidate.track.name } : {}),
          },
        }
      : {}),
    subtitleTracks,
    subtitleLanguages: [...subtitleLangs],
    audioTracks,
  };
}

/** Fetch and inspect an ARD HLS master manifest under strict byte and timeout budgets. */
export async function resolveArdHls(
  masterUrl: string,
  budget = new HttpRequestBudget(),
  signal?: AbortSignal,
  maximumHeight?: number
): Promise<ArdHlsResolution | null> {
  const hashHeight = getStreamHeight(masterUrl);
  const cleanUrl = hashHeight !== undefined ? masterUrl.split("#")[0] : masterUrl;
  if (!isArdHlsUrl(cleanUrl)) return null;
  await assertPublicHostnameResolves(cleanUrl);
  const response = await fetchWithRetry(
    cleanUrl,
    { signal, redirect: "error" },
    { requestBudget: budget, maxRetries: 0 }
  );
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const text = await readBoundedProviderText(response, budget.deadlineAt, 1024 * 1024, signal);
  return inspectArdHlsManifest(text, cleanUrl, maximumHeight ?? hashHeight);
}
