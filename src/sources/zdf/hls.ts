import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { assertPublicHostnameResolves } from "@/lib/ip-safety";
import { readBoundedProviderText } from "@/lib/bounded-provider-json";
import { parseHlsMasterManifest, type HlsMediaTrack } from "@/lib/hls-manifest";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_1, normalizeLanguageIso639_2 } from "@/lib/languages";
import { getStreamHeight } from "@/lib/stream-url";
import type { SourceAudioKind, SourceAudioTrack, SourceSubtitleTrack } from "../types";
import type { ZdfHlsResolution } from "./types";
import { isZdfHlsUrl } from "./urls";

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

function normalizeTrackLang1(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned === "und" || cleaned === "unknown" || cleaned === "zxx") return null;
  const iso1 = normalizeLanguageIso639_1(cleaned);
  return iso1 && iso1 !== "und" && iso1 !== "multi" ? iso1 : null;
}

function normalizeTrackLang2(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned === "und" || cleaned === "unknown" || cleaned === "zxx") return null;
  return normalizeLanguageIso639_2(cleaned) ?? null;
}

/** Infer language from ZDF/3sat track names such as "Originalton (Englisch)" or "Deutsch". */
function inferLanguageFromName(name: string): string | null {
  const lower = name.toLowerCase();
  if (/\b(?:deutsch|german)\b/.test(lower)) return "de";
  if (/\b(?:englisch|english)\b/.test(lower)) return "en";
  if (/\b(?:franz[öo]sisch|french|fran[çc]ais)\b/.test(lower)) return "fr";
  if (/\b(?:spanisch|spanish|espa[ñn]ol)\b/.test(lower)) return "es";
  if (/\b(?:italienisch|italian|italiano)\b/.test(lower)) return "it";
  if (/\b(?:d[äa]nisch|danish)\b/.test(lower)) return "da";
  if (/\b(?:schwedisch|swedish)\b/.test(lower)) return "sv";
  if (/\b(?:norwegisch|norwegian)\b/.test(lower)) return "no";
  if (/\b(?:niederl[äa]ndisch|dutch)\b/.test(lower)) return "nl";
  if (/\b(?:polnisch|polish)\b/.test(lower)) return "pl";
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

  const declaredLang = normalizeTrackLang1(track.language);
  const nameLang = inferLanguageFromName(track.name);
  const language = declaredLang ?? nameLang;
  const languageIso2 = normalizeTrackLang2(language ?? track.language);

  const hasOvName = /\b(?:originalton|originalfassung|originalversion|ov|omu)\b/i.test(track.name);
  const isGerman = isGermanLanguageCode(language);
  // German standard audio is never marked OV; foreign or explicitly tagged non-German audio is OV.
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

function toSubtitleTracks(tracks: HlsMediaTrack[]): SourceSubtitleTrack[] {
  const output: SourceSubtitleTrack[] = [];
  const seen = new Set<string>();
  for (const track of tracks) {
    if (!track.uri || seen.has(track.uri)) continue;
    seen.add(track.uri);
    const lang =
      normalizeTrackLang2(track.language) ??
      normalizeTrackLang2(inferLanguageFromName(track.name)) ??
      "deu";
    const hearingImpaired =
      track.describesMusicAndSound ||
      /\b(?:h[öo]rgesch[äa]digt|hoh|sdh|ut\s+f[üu]r\s+h[öo]rgesch[äa]digte)\b/i.test(track.name);
    output.push({
      url: track.uri,
      language: lang,
      format: "hls",
      ...(hearingImpaired ? { hearingImpaired: true } : {}),
      ...(track.forced ? { forced: true } : {}),
      ...(track.name ? { label: track.name } : {}),
    });
  }
  return output;
}

/**
 * Inspect a ZDF/3sat HLS master playlist using the shared RFC-8216 parser.
 * Separates Standard German, Clear Speech, AD, DGS, and Original Audio cleanly and
 * returns `null` when the playlist is a media playlist rather than a master manifest.
 */
export function inspectZdfHlsManifest(
  text: string,
  masterUrl: string,
  maximumHeight?: number
): ZdfHlsResolution | null {
  if (!isZdfHlsUrl(masterUrl)) return null;
  const manifest = parseHlsMasterManifest(text, masterUrl);
  if (manifest.variants.length === 0 && manifest.audioTracks.length === 0) {
    // Media playlist (no master variants/groups); callers fall back cleanly.
    return null;
  }

  const classifiedAudio = manifest.audioTracks.map(classifyHlsAudioTrack);
  const subtitleTracks = toSubtitleTracks(manifest.subtitleTracks);
  const audioTracks: SourceAudioTrack[] = classifiedAudio.map((entry) => ({
    language: entry.languageIso2 ?? entry.language ?? "und",
    kind: entry.kind,
    ...(entry.track.name ? { label: entry.track.name } : {}),
    ...(entry.track.uri ? { url: entry.track.uri } : {}),
  }));

  // Select primary audio track: German Standard > German Clear Speech; NEVER AD or DGS.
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
    // No German standard/clear track in manifest; report the non-AD/non-DGS track honestly (e.g. OV)
    // or fall back to the first declared audio track so callers never mislabel AD/OV as standard German.
    const nonAd = classifiedAudio.filter((entry) => !entry.audioDescription && !entry.signLanguage);
    const fallbackPool = nonAd.length > 0 ? nonAd : classifiedAudio;
    chosenAudio = fallbackPool.length > 0 ? [...fallbackPool].sort(rankTrack)[0] : null;
  }

  // Optional verified non-German original audio track for dual-audio MKV (E2.2); never AD/DGS.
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
    audioTracks,
  };
}

/** Fetch and inspect a ZDF/3sat HLS master manifest under strict byte and timeout budgets. */
export async function resolveZdfHls(
  masterUrl: string,
  budget = new HttpRequestBudget(),
  signal?: AbortSignal,
  maximumHeight?: number
): Promise<ZdfHlsResolution | null> {
  const hashHeight = getStreamHeight(masterUrl);
  const cleanUrl = hashHeight !== undefined ? masterUrl.split("#")[0] : masterUrl;
  if (!isZdfHlsUrl(cleanUrl)) return null;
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
  return inspectZdfHlsManifest(text, cleanUrl, maximumHeight ?? hashHeight);
}
