import { normalizeLanguageIso639_2 } from "@/lib/languages";
import type { MkvContainerMetadata, StagedSubtitleTrack } from "@/types/provider";
import type { SourceAudioKind } from "@/types/source-media";

const MAX_METADATA_VALUE_LENGTH = 250;
const ISO_DATE_PATTERN = /^(\d{4}-\d{2}-\d{2})(?:$|T)/;
const NON_CONCRETE_ISO2 = new Set(["und", "mul", "zxx"]);

export interface SecondaryAudioInput {
  path: string;
  language: string;
  title?: string;
  kind?: SourceAudioKind;
}

export type AdditionalAudioArg = SecondaryAudioInput | readonly SecondaryAudioInput[] | undefined;

function normalizeAdditionalAudioList(input: AdditionalAudioArg): SecondaryAudioInput[] {
  if (!input) return [];
  return Array.isArray(input) ? [...input] : [input as SecondaryAudioInput];
}

function resolveConcreteIso2(language: string | null | undefined): string | null {
  if (!language) return null;
  const iso2 = normalizeLanguageIso639_2(language);
  if (!iso2 || NON_CONCRETE_ISO2.has(iso2)) return null;
  return iso2;
}

function defaultAudioTrackTitle(iso2: string, kind?: SourceAudioKind): string {
  const langNames: Record<string, string> = {
    deu: "Deutsch",
    eng: "Englisch",
    fra: "Französisch",
    ita: "Italienisch",
    spa: "Spanisch",
    pol: "Polnisch",
    nld: "Niederländisch",
    dan: "Dänisch",
    swe: "Schwedisch",
    nor: "Norwegisch",
  };
  const base = langNames[iso2] ?? iso2.toUpperCase();
  if (kind === "audio-description") return `${base} (Audiodeskription)`;
  if (kind === "clear-speech") return `${base} (Klare Sprache)`;
  return base;
}

function audioTrackDisposition(kind?: SourceAudioKind): string {
  if (kind === "audio-description") return "visual_impaired";
  return "0";
}

/** Strip control chars, NUL, and line breaks; trim and cap to 250 characters. */
function sanitizeMkvTagValue(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, MAX_METADATA_VALUE_LENGTH).trim() || undefined;
}

function sanitizeMkvDate(value: string | undefined): string | undefined {
  const cleaned = sanitizeMkvTagValue(value);
  if (!cleaned) return undefined;
  const match = cleaned.match(ISO_DATE_PATTERN);
  return match ? match[1] : undefined;
}

/** Normalize optional MKV container metadata fail-closed against control characters. */
export function sanitizeMkvMetadata(
  metadata?: MkvContainerMetadata
): MkvContainerMetadata | undefined {
  if (!metadata) return undefined;
  const title = sanitizeMkvTagValue(metadata.title);
  const date = sanitizeMkvDate(metadata.date);
  const broadcaster = sanitizeMkvTagValue(metadata.broadcaster);
  if (!title && !date && !broadcaster) return undefined;
  return {
    ...(title ? { title } : {}),
    ...(date ? { date } : {}),
    ...(broadcaster ? { broadcaster } : {}),
  };
}

/** Build lossless `-metadata` flags for MKV container tags (`title`, `date`, `comment=Sender: ...`). */
export function buildMkvMetadataArgs(metadata?: MkvContainerMetadata): string[] {
  const clean = sanitizeMkvMetadata(metadata);
  if (!clean) return [];
  const args: string[] = [];
  if (clean.title) args.push("-metadata", `title=${clean.title}`);
  if (clean.date) args.push("-metadata", `date=${clean.date}`);
  if (clean.broadcaster) args.push("-metadata", `comment=Sender: ${clean.broadcaster}`);
  return args;
}

/** Build FFmpeg input, map, language, title, and disposition flags for staged SRT tracks. */
function buildSubtitleMuxArgs(
  subtitles: StagedSubtitleTrack[],
  firstInputIndex: number
): { inputs: string[]; maps: string[]; metadata: string[] } {
  const inputs: string[] = [];
  const maps: string[] = [];
  const metadata: string[] = [];
  for (let i = 0; i < subtitles.length; i++) {
    const sub = subtitles[i];
    const lang = normalizeLanguageIso639_2(sub.language) ?? "deu";
    inputs.push("-protocol_whitelist", "file", "-i", sub.path);
    maps.push("-map", `${firstInputIndex + i}:0`);
    metadata.push(`-metadata:s:s:${i}`, `language=${lang}`);
    if (sub.label) {
      const cleanLabel = sanitizeMkvTagValue(sub.label);
      if (cleanLabel) metadata.push(`-metadata:s:s:${i}`, `title=${cleanLabel}`);
    }
    const dispositions = [
      ...(sub.hearingImpaired ? ["hearing_impaired"] : []),
      ...(sub.forced ? ["forced"] : []),
    ];
    if (dispositions.length > 0) {
      metadata.push(`-disposition:s:${i}`, dispositions.join("+"));
    }
  }
  return { inputs, maps, metadata };
}

function buildAdditionalAudioArgs(
  tracks: readonly SecondaryAudioInput[],
  firstInputIndex: number
): { inputs: string[]; maps: string[]; metadata: string[] } {
  const inputs: string[] = [];
  const maps: string[] = [];
  const metadata: string[] = [];
  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i];
    const outStreamIdx = i + 1;
    const trackLang = normalizeLanguageIso639_2(track.language) ?? track.language;
    const trackTitle =
      sanitizeMkvTagValue(track.title) ?? defaultAudioTrackTitle(trackLang, track.kind);
    inputs.push("-protocol_whitelist", "file", "-i", track.path);
    maps.push("-map", `${firstInputIndex + i}:a:0`);
    metadata.push(
      `-metadata:s:a:${outStreamIdx}`,
      `language=${trackLang}`,
      `-metadata:s:a:${outStreamIdx}`,
      `title=${trackTitle}`,
      `-disposition:a:${outStreamIdx}`,
      audioTrackDisposition(track.kind)
    );
  }
  return { inputs, maps, metadata };
}

/**
 * Single-pass lossless MP4->MKV arguments combining optional primary audio language tagging,
 * 1..N additional audio tracks (with `visual_impaired` disposition for AD), staged SRT subtitles,
 * and sanitized MKV container metadata in one FFmpeg invocation.
 */
export function buildConvertMp4ToMkvArgs(
  mp4Path: string,
  mkvPath: string,
  subtitles: StagedSubtitleTrack[] = [],
  mkvMetadata?: MkvContainerMetadata,
  additionalAudio?: AdditionalAudioArg,
  primaryAudioLanguage?: string
): string[] {
  const extras = normalizeAdditionalAudioList(additionalAudio);
  const primaryLang =
    resolveConcreteIso2(primaryAudioLanguage) ?? (extras.length > 0 ? "deu" : null);
  const extraAudioArgs = buildAdditionalAudioArgs(extras, 1);
  const subArgs = buildSubtitleMuxArgs(subtitles, 1 + extras.length);

  const primaryAudioMeta: string[] = primaryLang
    ? [
        "-metadata:s:a:0",
        `language=${primaryLang}`,
        ...(extras.length > 0
          ? [
              "-metadata:s:a:0",
              `title=${defaultAudioTrackTitle(primaryLang)}`,
              "-disposition:a:0",
              "default",
            ]
          : []),
      ]
    : [];

  return [
    "-nostdin",
    "-protocol_whitelist",
    "file",
    "-i",
    mp4Path,
    ...extraAudioArgs.inputs,
    ...subArgs.inputs,
    ...(extras.length > 0 ? ["-map", "0:v:0", "-map", "0:a:0"] : ["-map", "0:v", "-map", "0:a"]),
    ...extraAudioArgs.maps,
    ...subArgs.maps,
    ...(subtitles.length > 0 ? ["-c:v", "copy", "-c:a", "copy", "-c:s", "srt"] : ["-c", "copy"]),
    ...primaryAudioMeta,
    ...extraAudioArgs.metadata,
    ...subArgs.metadata,
    ...buildMkvMetadataArgs(mkvMetadata),
    "-n", // Never overwrite another output, even on a stale-owner race.
    mkvPath,
  ];
}

export function buildMuxSubtitlesIntoMkvArgs(
  inputMkvPath: string,
  outputMkvPath: string,
  subtitles: StagedSubtitleTrack[],
  mkvMetadata?: MkvContainerMetadata
): string[] {
  const subArgs = buildSubtitleMuxArgs(subtitles, 1);
  return [
    "-nostdin",
    "-v",
    "error",
    "-protocol_whitelist",
    "file",
    "-i",
    inputMkvPath,
    ...subArgs.inputs,
    "-map",
    "0:v",
    "-map",
    "0:a",
    "-map",
    "0:s?",
    ...subArgs.maps,
    "-map_metadata",
    "0",
    "-c:v",
    "copy",
    "-c:a",
    "copy",
    "-c:s",
    "srt",
    ...subArgs.metadata,
    ...buildMkvMetadataArgs(mkvMetadata),
    "-n",
    outputMkvPath,
  ];
}

export function buildMergeVideoAudioArgs(
  videoPath: string,
  audioPath: string,
  outputPath: string,
  selectedAudioLanguage?: string,
  additionalAudio?: AdditionalAudioArg,
  mkvMetadata?: MkvContainerMetadata
): string[] {
  const extras = normalizeAdditionalAudioList(additionalAudio);
  const primaryLang =
    resolveConcreteIso2(selectedAudioLanguage) ?? (extras.length > 0 ? "deu" : null);
  const extraAudioArgs = buildAdditionalAudioArgs(extras, 2);
  const containerMetaArgs = outputPath.toLowerCase().endsWith(".mkv")
    ? buildMkvMetadataArgs(mkvMetadata)
    : [];
  // Tag primary audio with its verified ISO-639-2/T language code (never `und`).
  // When multi-track audio is active, mark 0:a:0 default and apply track-specific dispositions (e.g. visual_impaired for AD).
  return [
    "-nostdin",
    "-protocol_whitelist",
    "file",
    "-i",
    videoPath,
    "-protocol_whitelist",
    "file",
    "-i",
    audioPath,
    ...extraAudioArgs.inputs,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    ...extraAudioArgs.maps,
    "-c",
    "copy",
    ...(primaryLang ? ["-metadata:s:a:0", `language=${primaryLang}`] : []),
    ...(extras.length > 0 && primaryLang
      ? [
          "-disposition:a:0",
          "default",
          "-metadata:s:a:0",
          `title=${defaultAudioTrackTitle(primaryLang)}`,
        ]
      : []),
    ...extraAudioArgs.metadata,
    ...containerMetaArgs,
    "-n",
    outputPath,
  ];
}
