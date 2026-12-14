import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { stableUrlIdentity } from "@/lib/language-editions";
import {
  lookupLanguage,
  normalizeLanguageIso639_1,
  normalizeLanguageIso639_2,
} from "@/lib/languages";
import type { ApiResultItem } from "@/types";
import type { SourceAudioTrack, SourceSubtitleFormat, SourceSubtitleTrack } from "../types";

export interface ArdMediaLike {
  url: string;
  mimeType: string;
  audios: Array<{ languageCode: string; kind: string }>;
  maxHResolutionPx?: unknown;
  maxVResolutionPx?: unknown;
  originalLanguage: string | null;
}

export interface ArdRawSubtitleEntry {
  kind?: string | null;
  languageCode?: string | null;
  sources: Array<{ kind?: string | null; url: string }>;
}

/** Safe HTTPS syntax check for ARD media & subtitle URLs without CDN host allowlists. */
export function isSafeArdHttpsUrl(raw: string): boolean {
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

/** Syntax eligibility for ARD progressive MP4 URLs — no CDN host allowlists. */
export function isArdProgressiveMp4(raw: string): boolean {
  if (!isSafeArdHttpsUrl(raw)) return false;
  return /\.mp4$/i.test(new URL(raw).pathname);
}

/** Syntax eligibility for ARD HLS master/media playlists — no CDN host allowlists. */
export function isArdHlsUrl(raw: string): boolean {
  if (!isSafeArdHttpsUrl(raw)) return false;
  return /\.m3u8$/i.test(new URL(raw).pathname);
}

/** Non-allowlist heuristic to identify ARD HLS URLs without pinning CDN hosts. */
export function hasArdHlsHint(raw: string): boolean {
  if (!isArdHlsUrl(raw)) return false;
  const url = new URL(raw);
  return /(?:^|[./_-])(?:ard|ardmediathek|ard-mcdn|daserste|wdr|ndr|swr|mdr|rbb|br-hls|hr-hls|sr-hls|br-adaptive|ard-adaptive)(?:[./_-]|$)/i.test(
    `${url.hostname}${url.pathname}`
  );
}

export function isArdHlsMediaEntry(entry: { url: string; mimeType: string }): boolean {
  return entry.mimeType === "application/vnd.apple.mpegurl" || isArdHlsUrl(entry.url);
}

export function normalizeArdLanguage(value: string | null | undefined): string | null {
  if (
    !value ||
    !/^[a-z]{2,3}$/i.test(value.trim()) ||
    ["und", "mul", "zxx"].includes(value.trim().toLowerCase())
  ) {
    return null;
  }
  const iso1 = normalizeLanguageIso639_1(value.trim());
  return iso1 && iso1 !== "und" && iso1 !== "multi" ? iso1 : null;
}

export function normalizeTrackLang2(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned === "und" || cleaned === "mul" || cleaned === "zxx") return null;
  return normalizeLanguageIso639_2(cleaned) ?? null;
}

function validDimension(width: unknown, height: unknown): { width: number; height: number } | null {
  if (
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= 65_536 &&
    height <= 65_536
  ) {
    return { width, height };
  }
  return null;
}

export interface ArdEdition {
  audioLanguage: string;
  originalVersion: boolean;
  audioDescription: boolean;
  clearSpeech: boolean;
}

export type ArdAudioClassification =
  | { status: "declared"; edition: ArdEdition }
  | { status: "undeclared_mp4"; originalLanguage: string | null }
  | { status: "unmatched" }
  | { status: "conflict" };

/**
 * Match ARD Page-Gateway entries for a candidate URL: exact URL first, then
 * `stableUrlIdentity` fallback (ignores short-lived query tokens while keeping
 * unrecognized selectors like `&audio=other` separated). Unsafe URLs (fragments,
 * credentials, non-HTTPS, private hosts) never match via the fallback path.
 */
export function matchArdMediaEntries<T extends Pick<ArdMediaLike, "url">>(
  media: readonly T[],
  url: string
): T[] {
  const exact = media.filter((entry) => entry.url === url);
  if (exact.length > 0) return exact;
  if (!isSafeArdHttpsUrl(url)) return [];
  const targetIdentity = stableUrlIdentity(url);
  return media.filter(
    (entry) => isSafeArdHttpsUrl(entry.url) && stableUrlIdentity(entry.url) === targetIdentity
  );
}

function isUndeclaredArdAudioLanguage(value: string): boolean {
  const cleaned = value.trim().toLowerCase();
  return cleaned === "" || cleaned === "und" || cleaned === "unknown";
}

/** A German original production (`origLang=de`) is standard German audio, never an OV tag. */
export function isArdOriginalVersion(
  originalLanguage: string | null,
  audioLanguage: string
): boolean {
  if (originalLanguage === null || originalLanguage === "de") return false;
  return originalLanguage === audioLanguage;
}

/**
 * Classify ARD Page-Gateway audio declarations for one candidate URL.
 * Distinguishes an unambiguous declaration (`declared`) and a matched progressive MP4
 * with absent/unknown standard-audio declarations (`undeclared_mp4`, eligible for
 * bounded MP4 header probing) from `unmatched` URLs and fail-closed `conflict`s
 * (mixed languages, `mul`/`zxx`, sign-language, non-standard kinds with unknown language,
 * or conflicting entries sharing a `stableUrlIdentity`).
 */
export function classifyArdAudio(media: ArdMediaLike[], url: string): ArdAudioClassification {
  const matches = matchArdMediaEntries(media, url);
  if (!matches.length) return { status: "unmatched" };
  if (matches.some((entry) => entry.mimeType !== "video/mp4" && !isArdHlsMediaEntry(entry))) {
    return { status: "conflict" };
  }

  const allUndeclaredMp4 = matches.every(
    (entry) =>
      entry.mimeType === "video/mp4" &&
      entry.audios.every(
        (audio) =>
          (audio.kind === "standard" || audio.kind === "") &&
          isUndeclaredArdAudioLanguage(audio.languageCode)
      )
  );
  if (allUndeclaredMp4) {
    const origLang = matches[0].originalLanguage;
    if (matches.some((entry) => entry.originalLanguage !== origLang)) {
      return { status: "conflict" };
    }
    return { status: "undeclared_mp4", originalLanguage: origLang };
  }

  if (matches.some((entry) => !entry.audios.length)) return { status: "conflict" };
  const declarations = matches.flatMap((entry) =>
    entry.audios.map((audio) => ({
      language: normalizeArdLanguage(audio.languageCode),
      kind: audio.kind,
      originalLanguage: entry.originalLanguage,
    }))
  );
  const first = declarations[0];
  if (
    !first?.language ||
    declarations.some(
      (entry) =>
        !entry.language ||
        !["standard", "audio-description", "speech-optimized"].includes(entry.kind) ||
        entry.language !== first.language ||
        entry.kind !== first.kind ||
        entry.originalLanguage !== first.originalLanguage
    )
  ) {
    return { status: "conflict" };
  }

  return {
    status: "declared",
    edition: {
      audioLanguage: first.language,
      originalVersion: isArdOriginalVersion(first.originalLanguage, first.language),
      audioDescription: first.kind === "audio-description",
      clearSpeech: first.kind === "speech-optimized",
    },
  };
}

/**
 * Resolve an unambiguous Page-Gateway audio edition for one ARD URL (progressive MP4 or
 * declared HLS entry). Returns `null` for unmatched, undeclared, or conflicting tracks.
 */
export function ardEdition(media: ArdMediaLike[], url: string): ArdEdition | null {
  const classified = classifyArdAudio(media, url);
  return classified.status === "declared" ? classified.edition : null;
}

/** Resolve consistent Page-Gateway video dimensions for one ARD URL; fails closed on conflicts. */
export function ardDimensions(media: ArdMediaLike[], url: string) {
  const matches = matchArdMediaEntries(media, url);
  const dims = matches
    .map((entry) => validDimension(entry.maxHResolutionPx, entry.maxVResolutionPx))
    .filter((entry): entry is { width: number; height: number } => entry !== null);
  if (!dims.length) return null;
  if (dims.some((entry) => entry.width !== dims[0].width || entry.height !== dims[0].height))
    return null;
  return dims[0];
}

export function inferSubtitleFormat(
  kind: string | null | undefined,
  url: string
): SourceSubtitleFormat {
  const lowerKind = (kind ?? "").trim().toLowerCase();
  const lowerUrl = url.toLowerCase();
  if (lowerKind.includes("vtt") || lowerUrl.includes(".vtt")) return "vtt";
  if (lowerKind.includes("ebutt") || lowerKind.includes("ttml") || lowerUrl.includes("ttml")) {
    return "ttml";
  }
  if (lowerKind.includes("srt") || lowerUrl.includes(".srt")) return "srt";
  return "xml";
}

function subtitleSourcePriority(kind: string | null | undefined, url: string): number {
  const format = inferSubtitleFormat(kind, url);
  const lowerKind = (kind ?? "").trim().toLowerCase();
  if (lowerKind === "webvtt" || format === "vtt") return 0;
  if (lowerKind === "ebutt" || format === "ttml") return 1;
  if (format === "srt") return 2;
  return 3;
}

export function isHearingImpairedKind(kind: string | null | undefined): boolean {
  if (!kind) return false;
  return /hoh|sdh|hearing[-_\s]?impaired|hard[-_\s]?of[-_\s]?hearing|h[öo]rgesch[äa]digt|closed[-_\s]?captions/i.test(
    kind
  );
}

/** Extract safe HTTPS direct subtitle tracks from ARD Page-Gateway `mediaCollection.embedded.subtitles`. */
export function extractArdSubtitles(entries: ArdRawSubtitleEntry[]): SourceSubtitleTrack[] {
  const output: SourceSubtitleTrack[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const safeSources = entry.sources
      .filter((src) => isSafeArdHttpsUrl(src.url) && !isArdHlsUrl(src.url))
      .sort(
        (a, b) => subtitleSourcePriority(a.kind, a.url) - subtitleSourcePriority(b.kind, b.url)
      );
    const chosen = safeSources[0];
    if (!chosen) continue;

    const key = stableUrlIdentity(chosen.url);
    if (seen.has(key)) continue;
    seen.add(key);

    const language = normalizeTrackLang2(entry.languageCode) ?? "deu";
    const format = inferSubtitleFormat(chosen.kind ?? entry.kind, chosen.url);
    const hearingImpaired = isHearingImpairedKind(entry.kind) || isHearingImpairedKind(chosen.kind);

    output.push({
      url: chosen.url,
      language,
      format,
      ...(hearingImpaired ? { hearingImpaired: true } : {}),
    });
  }

  return output;
}

export function fallbackArdCatalogueSubtitle(item: ApiResultItem): SourceSubtitleTrack[] {
  const url = item.url_subtitle?.trim();
  if (!url || !isSafeArdHttpsUrl(url) || isArdHlsUrl(url)) return [];
  return [{ url, language: "deu", format: inferSubtitleFormat(null, url) }];
}

export function mergeArdSubtitleTracks(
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

export function ardSubtitleLanguageCodes(
  tracks: SourceSubtitleTrack[],
  extraIso1: string[] = []
): string[] {
  const codes = new Set<string>();
  for (const track of tracks) {
    const iso1 = normalizeLanguageIso639_1(track.language);
    if (iso1 && iso1 !== "und" && iso1 !== "multi") codes.add(iso1);
  }
  for (const code of extraIso1) {
    const iso1 = normalizeLanguageIso639_1(code);
    if (iso1 && iso1 !== "und" && iso1 !== "multi") codes.add(iso1);
  }
  return [...codes];
}

/**
 * Pick deterministically the smallest progressive MP4 rendition carrying the verified
 * non-German original audio track (`audios[0].kind === "standard"`, never AD/KS/DGS).
 */
export function extractArdOriginalAudioTrack(media: ArdMediaLike[]): SourceAudioTrack | null {
  const ovLang = media.find((entry) => entry.originalLanguage)?.originalLanguage ?? null;
  if (!ovLang || ovLang === "de") return null;

  const candidates = media
    .filter((entry) => {
      if (entry.mimeType !== "video/mp4" || !isArdProgressiveMp4(entry.url)) return false;
      if (/(?:^|[/_.-])(?:dgs|gebaerdensprache)(?:[/_.-]|$)/i.test(entry.url)) return false;
      if (entry.audios.length !== 1) return false;
      const audio = entry.audios[0];
      if (audio.kind !== "standard") return false;
      return normalizeArdLanguage(audio.languageCode) === ovLang;
    })
    .map((entry) => {
      const dim = validDimension(entry.maxHResolutionPx, entry.maxVResolutionPx);
      return {
        url: entry.url,
        pixels: dim ? dim.width * dim.height : Number.MAX_SAFE_INTEGER,
      };
    })
    .sort((a, b) => a.pixels - b.pixels || a.url.localeCompare(b.url));

  const smallest = candidates[0];
  if (!smallest) return null;
  const langEntry = lookupLanguage(ovLang);
  return {
    language: ovLang,
    kind: "original",
    url: smallest.url,
    label: langEntry
      ? `Originalton (${langEntry.germanName})`
      : `Originalton (${ovLang.toUpperCase()})`,
  };
}

/** Merge HLS audio tracks with an optional ARD progressive OV MP4 track for German standard renditions. */
export function mergeArdAudioTracks(
  hlsTracks: SourceAudioTrack[] | undefined,
  ovTrack: SourceAudioTrack | null,
  mainUrl: string,
  edition: {
    audioLanguage: string | null;
    originalVersion: boolean;
    audioDescription: boolean;
    signLanguage: boolean;
  }
): SourceAudioTrack[] {
  const result: SourceAudioTrack[] = [...(hlsTracks ?? [])];
  if (
    ovTrack?.url &&
    edition.audioLanguage === "de" &&
    !edition.originalVersion &&
    !edition.audioDescription &&
    !edition.signLanguage &&
    stableUrlIdentity(ovTrack.url) !== stableUrlIdentity(mainUrl) &&
    !result.some(
      (t) =>
        t.kind === "original" &&
        t.url &&
        stableUrlIdentity(t.url) === stableUrlIdentity(ovTrack.url!)
    )
  ) {
    result.push(ovTrack);
  }
  return result;
}
