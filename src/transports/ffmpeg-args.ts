import { normalizeLanguageIso639_2 } from "@/lib/languages";
import type { MkvContainerMetadata, StagedSubtitleTrack } from "@/types/provider";

const MAX_METADATA_VALUE_LENGTH = 250;
const ISO_DATE_PATTERN = /^(\d{4}-\d{2}-\d{2})(?:$|T)/;

export interface SecondaryAudioInput {
  path: string;
  language: string;
  title?: string;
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
  firstInputIndex: number,
  existingSubtitleCount = 0
): { inputs: string[]; maps: string[]; metadata: string[] } {
  const inputs: string[] = [];
  const maps: string[] = [];
  const metadata: string[] = [];
  const baseIndex =
    Number.isInteger(existingSubtitleCount) && existingSubtitleCount > 0
      ? existingSubtitleCount
      : 0;
  for (let i = 0; i < subtitles.length; i++) {
    const sub = subtitles[i];
    const outIdx = baseIndex + i;
    const lang = normalizeLanguageIso639_2(sub.language) ?? "deu";
    inputs.push("-protocol_whitelist", "file", "-i", sub.path);
    maps.push("-map", `${firstInputIndex + i}:0`);
    metadata.push(`-metadata:s:s:${outIdx}`, `language=${lang}`);
    if (sub.label) {
      const cleanLabel = sanitizeMkvTagValue(sub.label);
      if (cleanLabel) metadata.push(`-metadata:s:s:${outIdx}`, `title=${cleanLabel}`);
    }
    const dispositions = [
      ...(sub.hearingImpaired ? ["hearing_impaired"] : []),
      ...(sub.forced ? ["forced"] : []),
    ];
    if (dispositions.length > 0) {
      metadata.push(`-disposition:s:${outIdx}`, dispositions.join("+"));
    }
  }
  return { inputs, maps, metadata };
}

export function buildConvertMp4ToMkvArgs(
  mp4Path: string,
  mkvPath: string,
  subtitles: StagedSubtitleTrack[] = [],
  mkvMetadata?: MkvContainerMetadata,
  secondaryAudio?: SecondaryAudioInput,
  primaryAudioLanguage?: string | null
): string[] {
  const subArgs = buildSubtitleMuxArgs(subtitles, secondaryAudio ? 2 : 1);
  if (secondaryAudio) {
    const secondaryLang =
      normalizeLanguageIso639_2(secondaryAudio.language) ?? secondaryAudio.language;
    const secondaryTitle = sanitizeMkvTagValue(secondaryAudio.title) ?? secondaryLang;
    return [
      "-nostdin",
      "-protocol_whitelist",
      "file",
      "-i",
      mp4Path,
      "-protocol_whitelist",
      "file",
      "-i",
      secondaryAudio.path,
      ...subArgs.inputs,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0",
      "-map",
      "1:a:0",
      ...subArgs.maps,
      ...(subtitles.length > 0 ? ["-c:v", "copy", "-c:a", "copy", "-c:s", "srt"] : ["-c", "copy"]),
      "-metadata:s:a:0",
      "language=deu",
      "-metadata:s:a:0",
      "title=Deutsch",
      "-disposition:a:0",
      "default",
      "-metadata:s:a:1",
      `language=${secondaryLang}`,
      "-metadata:s:a:1",
      `title=${secondaryTitle}`,
      "-disposition:a:1",
      "0",
      ...subArgs.metadata,
      ...buildMkvMetadataArgs(mkvMetadata),
      "-n", // Never overwrite another output, even on a stale-owner race.
      mkvPath,
    ];
  }
  const normalizedPrimaryLang = primaryAudioLanguage
    ? normalizeLanguageIso639_2(primaryAudioLanguage)
    : null;
  const primaryAudioMeta =
    normalizedPrimaryLang && normalizedPrimaryLang !== "mul"
      ? ["-metadata:s:a:0", `language=${normalizedPrimaryLang}`]
      : [];
  return [
    "-nostdin",
    "-protocol_whitelist",
    "file",
    "-i",
    mp4Path,
    ...subArgs.inputs,
    "-map",
    "0:v",
    "-map",
    "0:a",
    ...subArgs.maps,
    ...(subtitles.length > 0 ? ["-c:v", "copy", "-c:a", "copy", "-c:s", "srt"] : ["-c", "copy"]),
    ...primaryAudioMeta,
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
  mkvMetadata?: MkvContainerMetadata,
  existingSubtitleCount = 0
): string[] {
  const subArgs = buildSubtitleMuxArgs(subtitles, 1, existingSubtitleCount);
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
  secondaryAudio?: SecondaryAudioInput,
  mkvMetadata?: MkvContainerMetadata
): string[] {
  const primaryLang = selectedAudioLanguage
    ? normalizeLanguageIso639_2(selectedAudioLanguage)
    : secondaryAudio
      ? "deu"
      : null;
  const secondaryLang = secondaryAudio
    ? (normalizeLanguageIso639_2(secondaryAudio.language) ?? secondaryAudio.language)
    : undefined;
  const secondaryTitle = secondaryAudio
    ? (sanitizeMkvTagValue(secondaryAudio.title) ?? secondaryLang)
    : undefined;
  const containerMetaArgs = outputPath.toLowerCase().endsWith(".mkv")
    ? buildMkvMetadataArgs(mkvMetadata)
    : [];
  // Tag primary audio with its verified ISO-639-2/T language code (never `und`).
  // When dual-audio is active, tag 0:a:0 as default German and 0:a:1 as non-default original.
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
    ...(secondaryAudio ? ["-protocol_whitelist", "file", "-i", secondaryAudio.path] : []),
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    ...(secondaryAudio ? ["-map", "2:a:0"] : []),
    "-c",
    "copy",
    ...(primaryLang ? ["-metadata:s:a:0", `language=${primaryLang}`] : []),
    ...(secondaryAudio
      ? [
          "-disposition:a:0",
          "default",
          "-metadata:s:a:0",
          "title=Deutsch",
          "-metadata:s:a:1",
          `language=${secondaryLang}`,
          "-disposition:a:1",
          "0",
          "-metadata:s:a:1",
          `title=${secondaryTitle}`,
        ]
      : []),
    ...containerMetaArgs,
    "-n",
    outputPath,
  ];
}
