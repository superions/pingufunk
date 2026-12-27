import type { HlsMediaTrack } from "@/lib/hls-manifest";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_1, normalizeLanguageIso639_2 } from "@/lib/languages";
import type { SourceAudioKind } from "./types";

export interface ClassifiedHlsAudio {
  track: HlsMediaTrack;
  language: string | null;
  languageIso2: string | null;
  kind: SourceAudioKind;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
}

/** Normalize an HLS or broadcaster track language token to ISO-639-1 (`de`, `en`, ...). */
export function normalizeTrackLang1(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (
    !cleaned ||
    cleaned === "und" ||
    cleaned === "mul" ||
    cleaned === "unknown" ||
    cleaned === "zxx"
  ) {
    return null;
  }
  const iso1 = normalizeLanguageIso639_1(cleaned);
  return iso1 && iso1 !== "und" && iso1 !== "multi" ? iso1 : null;
}

/** Normalize an HLS or broadcaster track language token to ISO-639-2 (`deu`, `eng`, ...). */
export function normalizeTrackLang2(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (
    !cleaned ||
    cleaned === "und" ||
    cleaned === "mul" ||
    cleaned === "unknown" ||
    cleaned === "zxx"
  ) {
    return null;
  }
  return normalizeLanguageIso639_2(cleaned) ?? null;
}

/** Infer an ISO-639-1 language code from broadcaster track names like "Originalton (Englisch)". */
export function inferLanguageFromName(name: string): string | null {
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

/**
 * Classify an RFC-8216 HLS `TYPE=AUDIO` track across ARD and ZDF/3sat manifests.
 * Separates Standard German, Clear Speech, Audio Description, Sign Language (DGS), and
 * Original Version tracks without mislabeling German standard audio as OV.
 */
export function classifyHlsAudioTrack(track: HlsMediaTrack): ClassifiedHlsAudio {
  const combined = `${track.name} ${track.characteristics.join(" ")} ${track.uri ?? ""}`;
  const audioDescription =
    track.describesVideo ||
    /\b(?:audiodeskription|h[öo]rfilm|h[öo]rfassung)\b|(?:^|[._-])ad(?:[._-]|$)/i.test(combined);
  const signLanguage =
    /\b(?:geb[äa]rdensprache|gebaerdensprache)\b|(?:^|[._-])dgs(?:[._-]|$)/i.test(combined);
  const clearSpeech =
    track.enhancesSpeech || /\b(?:klare\s+sprache|clear\s*speech)\b/i.test(combined);

  const declaredLang = normalizeTrackLang1(track.language);
  const language = declaredLang ?? inferLanguageFromName(track.name);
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
