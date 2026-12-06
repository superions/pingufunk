import { stableUrlIdentity } from "@/lib/language-editions";
import { normalizeLanguageIso639_1, normalizeLanguageIso639_2 } from "@/lib/languages";
import type { ApiResultItem } from "@/types";
import type { SourceSubtitleFormat, SourceSubtitleTrack } from "../types";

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
    return url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash;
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

/**
 * Resolve audio edition for one exact ARD URL (progressive MP4 or declared HLS entry).
 * Separates standard, audio-description and speech-optimized tracks;
 * origLang=de on a German production is standard German, NOT OV.
 */
export function ardEdition(media: ArdMediaLike[], url: string) {
  const matches = media.filter((entry) => entry.url === url);
  if (
    !matches.length ||
    matches.some(
      (entry) =>
        (entry.mimeType !== "video/mp4" && !isArdHlsMediaEntry(entry)) || !entry.audios.length
    )
  )
    return null;
  const declarations = matches.flatMap((entry) =>
    entry.audios.map((audio) => ({
      language: normalizeArdLanguage(audio.languageCode),
      kind: audio.kind,
      originalLanguage: entry.originalLanguage,
    }))
  );
  if (
    declarations.some(
      (entry) =>
        !entry.language ||
        !["standard", "audio-description", "speech-optimized"].includes(entry.kind) ||
        JSON.stringify(entry) !== JSON.stringify(declarations[0])
    )
  )
    return null;
  const first = declarations[0];
  const isGermanProduction = first.originalLanguage === "de";
  return {
    audioLanguage: first.language!,
    // A German original production (origLang=de) is standard German audio, not an OV tag.
    originalVersion:
      first.originalLanguage === null || isGermanProduction
        ? false
        : first.originalLanguage === first.language,
    audioDescription: first.kind === "audio-description",
    clearSpeech: first.kind === "speech-optimized",
  };
}

export function ardDimensions(media: ArdMediaLike[], url: string) {
  const matches = media.filter((entry) => entry.url === url);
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
