/**
 * Pure RFC-8216 HLS master playlist parser shared across broadcaster modules (ARTE, ZDF/3sat).
 * Enforces strict byte/line budgets and HTTPS URL safety without CDN host allowlists.
 */

const DEFAULT_MAX_MANIFEST_BYTES = 1024 * 1024;
const DEFAULT_MAX_MANIFEST_LINES = 8_192;
const MAX_DIMENSION_PX = 65_536;

import { isLoopbackTestHttpUrl, isPrivateOrLoopbackHostname } from "./ip-safety";
import type { SourceMediaCodecs } from "@/types/source-media";

export interface HlsMediaTrack {
  type: "AUDIO" | "SUBTITLES";
  groupId: string;
  name: string;
  language: string | null;
  uri: string | null;
  /** RFC-8216 `CHANNELS` count (e.g. `2`, `6` for 5.1 / `6/JOC`, `8` for 7.1), or `null` when absent. */
  channels?: number | null;
  isDefault: boolean;
  autoSelect: boolean;
  forced: boolean;
  characteristics: string[];
  /** True when CHARACTERISTICS declares `public.accessibility.describes-video` (AD). */
  describesVideo: boolean;
  /** True when CHARACTERISTICS declares `public.accessibility.enhances-speech-intelligibility`. */
  enhancesSpeech: boolean;
  /** True when CHARACTERISTICS declares `public.accessibility.transcribes-spoken-dialog`. */
  transcribesSpokenDialog: boolean;
  /** True when CHARACTERISTICS declares `public.accessibility.describes-music-and-sound`. */
  describesMusicAndSound: boolean;
}

interface HlsVideoVariant {
  uri: string;
  bandwidth: number | null;
  averageBandwidth: number | null;
  width: number | null;
  height: number | null;
  codecs: string | null;
  audioGroupId: string | null;
  subtitlesGroupId: string | null;
}

export interface HlsMasterManifest {
  masterUrl: string;
  audioTracks: HlsMediaTrack[];
  subtitleTracks: HlsMediaTrack[];
  variants: HlsVideoVariant[];
}

export interface HlsParseOptions {
  maxBytes?: number;
  maxLines?: number;
  /** Require `.m3u8` extension on resolved rendition URIs (default: false for generic manifests). */
  requireM3u8Renditions?: boolean;
}

/**
 * Parse an RFC-8216 attribute list (`KEY=VALUE,KEY2="quoted, value"`).
 * Preserves commas inside quoted strings and rejects malformed empty keys.
 */
export function parseHlsAttributes(attributeList: string): Record<string, string> {
  const result: Record<string, string> = {};
  const input = attributeList.trim();
  let i = 0;

  while (i < input.length) {
    while (i < input.length && (input[i] === "," || input[i] === " " || input[i] === "\t")) {
      i++;
    }
    if (i >= input.length) break;

    const eqIndex = input.indexOf("=", i);
    if (eqIndex < 0) break;

    const key = input.slice(i, eqIndex).trim();
    i = eqIndex + 1;
    if (!/^[A-Z0-9-]+$/.test(key)) {
      // Advance past invalid token to avoid infinite loop.
      const nextComma = input.indexOf(",", i);
      if (nextComma < 0) break;
      i = nextComma + 1;
      continue;
    }

    let value = "";
    if (input[i] === '"') {
      i++;
      const start = i;
      while (i < input.length && input[i] !== '"') {
        i++;
      }
      value = input.slice(start, i);
      if (input[i] === '"') i++;
    } else {
      const start = i;
      while (i < input.length && input[i] !== ",") {
        i++;
      }
      value = input.slice(start, i).trim();
    }

    result[key] = value;
  }

  return result;
}

function parsePositiveInt(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Parse RFC-8216 `#EXT-X-MEDIA` `CHANNELS` attribute (e.g. `"2"`, `"6"`, `"6/JOC"`, `"8"`).
 * Returns the leading channel count (`1..16`), or `null` when missing or malformed.
 */
export function parseHlsChannels(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^(\d{1,2})(?:\/[A-Za-z0-9._-]+)?$/.exec(value.trim());
  if (!match) return null;
  const count = Number(match[1]);
  return Number.isSafeInteger(count) && count >= 1 && count <= 16 ? count : null;
}

/** Map a channel count to canonical `SourceMediaCodecs["audioChannels"]`. */
export function normalizeAudioChannelsTag(
  channels: number | null | undefined
): SourceMediaCodecs["audioChannels"] | undefined {
  if (!channels || !Number.isFinite(channels)) return undefined;
  if (channels >= 8) return "7.1";
  if (channels >= 6) return "5.1";
  if (channels >= 1) return "2.0";
  return undefined;
}

/** Parse RFC-8216 `CODECS` string + optional `CHANNELS` count into `SourceMediaCodecs`. */
export function parseHlsCodecsToSourceMediaCodecs(
  codecsRaw: string | null | undefined,
  audioChannelsCount?: number | null
): SourceMediaCodecs | undefined {
  let videoCodec: SourceMediaCodecs["videoCodec"];
  let audioCodec: SourceMediaCodecs["audioCodec"];

  if (codecsRaw) {
    const tokens = codecsRaw
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean);
    for (const token of tokens) {
      if (!videoCodec) {
        if (token.startsWith("hvc1") || token.startsWith("hev1")) videoCodec = "hevc";
        else if (token.startsWith("av01")) videoCodec = "av1";
        else if (token.startsWith("vp09") || token.startsWith("vp9")) videoCodec = "vp9";
        else if (token.startsWith("avc1") || token.startsWith("avc3")) videoCodec = "h264";
      }
      if (!audioCodec) {
        if (token.startsWith("ec-3")) audioCodec = "eac3";
        else if (token.startsWith("ac-3")) audioCodec = "ac3";
        else if (token === "opus" || token.startsWith("opus.")) audioCodec = "opus";
        else if (token.startsWith("mp4a")) audioCodec = "aac";
      }
    }
  }

  const audioChannels = normalizeAudioChannelsTag(audioChannelsCount);
  if (!videoCodec && !audioCodec && !audioChannels) return undefined;
  return {
    ...(videoCodec ? { videoCodec } : {}),
    ...(audioCodec ? { audioCodec } : {}),
    ...(audioChannels ? { audioChannels } : {}),
  };
}

function parseResolution(value: string | undefined): { width: number; height: number } | null {
  if (!value) return null;
  const match = /^(\d+)x(\d+)$/i.exec(value.trim());
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_DIMENSION_PX ||
    height > MAX_DIMENSION_PX
  ) {
    return null;
  }
  return { width, height };
}

/** Resolve a rendition URI against the master playlist URL while enforcing HTTPS-only safety. */
export function resolveSafeHlsUrl(
  rawUri: string,
  masterUrl: string,
  requireM3u8 = false,
  allowLoopbackTest = false
): string {
  const trimmed = rawUri.trim();
  if (!trimmed) throw new Error("Empty HLS rendition URI");
  let resolved: URL;
  try {
    resolved = new URL(trimmed, masterUrl);
  } catch {
    throw new Error("Invalid HLS rendition URI");
  }
  const loopbackTest = allowLoopbackTest && isLoopbackTestHttpUrl(resolved);
  if (
    (resolved.protocol !== "https:" && !loopbackTest) ||
    resolved.username ||
    resolved.password ||
    (!loopbackTest && resolved.port) ||
    resolved.hash ||
    (!loopbackTest && isPrivateOrLoopbackHostname(resolved.hostname))
  ) {
    throw new Error("Unsafe HLS rendition URI");
  }
  if (requireM3u8 && !/\.m3u8$/i.test(resolved.pathname)) {
    throw new Error("HLS rendition URI must point to an .m3u8 playlist");
  }
  return resolved.toString();
}

export interface ExtractedHlsPlaylistUris {
  readonly isMaster: boolean;
  /** All safe resolved URIs referenced anywhere in the playlist (variants, media tracks, keys, maps, segments). */
  readonly uris: string[];
  /** Child playlist URIs (variants + media tracks) that should also be inspected recursively before yt-dlp runs. */
  readonly childPlaylistUris: string[];
}

const HLS_TAG_WITH_URI =
  /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF|KEY|SESSION-KEY|MAP|SESSION-DATA):(.*)$/;

/**
 * Inspect an HLS master or media playlist and extract every external URI (variants, media tracks,
 * `#EXT-X-KEY` encryption keys, `#EXT-X-MAP` init segments, and media segment URLs).
 * Fails closed on any `file://`, non-HTTPS, credentialed, private, loopback, or cloud-metadata URI
 * before `yt-dlp` / FFmpeg is allowed to fetch the playlist.
 */
export function extractHlsPlaylistUris(
  text: string,
  playlistUrl: string,
  options: { maxBytes?: number; maxLines?: number; allowLoopbackTest?: boolean } = {}
): ExtractedHlsPlaylistUris {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
  const maxLines = options.maxLines ?? DEFAULT_MAX_MANIFEST_LINES;
  const allowLoopbackTest = Boolean(options.allowLoopbackTest);
  const safeBaseUrl = resolveSafeHlsUrl(
    playlistUrl.split("#")[0],
    playlistUrl.split("#")[0],
    false,
    allowLoopbackTest
  );

  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error("HLS manifest exceeds maximum byte budget");
  }
  const normalizedText = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (!normalizedText.startsWith("#EXTM3U")) {
    throw new Error("Invalid HLS manifest: missing #EXTM3U header");
  }

  const lines = normalizedText.split(/\r?\n/);
  if (lines.length > maxLines) {
    throw new Error("HLS manifest exceeds maximum line budget");
  }

  const uris = new Set<string>();
  const childPlaylistUris = new Set<string>();
  let isMaster = false;
  let expectingVariantUri = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      isMaster = true;
      expectingVariantUri = true;
      continue;
    }

    const tagMatch = HLS_TAG_WITH_URI.exec(line);
    if (tagMatch) {
      const attrs = parseHlsAttributes(tagMatch[1]);
      if (line.startsWith("#EXT-X-MEDIA:") || line.startsWith("#EXT-X-I-FRAME-STREAM-INF:")) {
        isMaster = true;
      }
      if (attrs.URI !== undefined) {
        // Explicit empty or unsafe URI attribute on KEY/MAP/MEDIA fails closed.
        const resolved = resolveSafeHlsUrl(attrs.URI, safeBaseUrl, false, allowLoopbackTest);
        uris.add(resolved);
        if (line.startsWith("#EXT-X-MEDIA:") || line.startsWith("#EXT-X-I-FRAME-STREAM-INF:")) {
          childPlaylistUris.add(resolved);
        }
      }
      continue;
    }

    if (line.startsWith("#")) continue;

    const resolved = resolveSafeHlsUrl(line, safeBaseUrl, false, allowLoopbackTest);
    uris.add(resolved);
    if (expectingVariantUri) {
      childPlaylistUris.add(resolved);
      expectingVariantUri = false;
    }
  }

  return {
    isMaster,
    uris: [...uris],
    childPlaylistUris: [...childPlaylistUris],
  };
}

function parseMediaTrack(
  attrs: Record<string, string>,
  masterUrl: string,
  requireM3u8: boolean
): HlsMediaTrack | null {
  const type = attrs.TYPE;
  if (type !== "AUDIO" && type !== "SUBTITLES") return null;

  const groupId = attrs["GROUP-ID"]?.trim() ?? "";
  const name = attrs.NAME?.trim() ?? "";
  const rawLang = attrs.LANGUAGE?.trim();
  const language = rawLang && rawLang.length > 0 ? rawLang : null;
  const uri = attrs.URI
    ? resolveSafeHlsUrl(attrs.URI, masterUrl, type === "AUDIO" && requireM3u8)
    : null;

  const characteristics = (attrs.CHARACTERISTICS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const lowerCharacteristics = new Set(characteristics.map((entry) => entry.toLowerCase()));

  return {
    type,
    groupId,
    name,
    language,
    uri,
    channels: type === "AUDIO" ? parseHlsChannels(attrs.CHANNELS) : null,
    isDefault: attrs.DEFAULT === "YES",
    autoSelect: attrs.AUTOSELECT === "YES",
    forced: attrs.FORCED === "YES",
    characteristics,
    describesVideo: lowerCharacteristics.has("public.accessibility.describes-video"),
    enhancesSpeech: lowerCharacteristics.has(
      "public.accessibility.enhances-speech-intelligibility"
    ),
    transcribesSpokenDialog: lowerCharacteristics.has(
      "public.accessibility.transcribes-spoken-dialog"
    ),
    describesMusicAndSound: lowerCharacteristics.has(
      "public.accessibility.describes-music-and-sound"
    ),
  };
}

/**
 * Parse an RFC-8216 HLS master playlist into structured audio tracks, subtitle tracks, and video variants.
 * Throws on missing `#EXTM3U`, oversized manifests, or unsafe non-HTTPS/credentialed URIs.
 */
export function parseHlsMasterManifest(
  text: string,
  masterUrl: string,
  options: HlsParseOptions = {}
): HlsMasterManifest {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
  const maxLines = options.maxLines ?? DEFAULT_MAX_MANIFEST_LINES;
  const requireM3u8 = options.requireM3u8Renditions ?? false;

  // Validate master URL upfront so relative URL resolution always has an HTTPS base.
  const safeMasterUrl = resolveSafeHlsUrl(masterUrl.split("#")[0], masterUrl.split("#")[0], false);

  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error("HLS manifest exceeds maximum byte budget");
  }
  const normalizedText = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (!normalizedText.startsWith("#EXTM3U")) {
    throw new Error("Invalid HLS manifest: missing #EXTM3U header");
  }

  const lines = normalizedText.split(/\r?\n/);
  if (lines.length > maxLines) {
    throw new Error("HLS manifest exceeds maximum line budget");
  }

  const audioTracks: HlsMediaTrack[] = [];
  const subtitleTracks: HlsMediaTrack[] = [];
  const variants: HlsVideoVariant[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseHlsAttributes(line.slice("#EXT-X-MEDIA:".length));
      const track = parseMediaTrack(attrs, safeMasterUrl, requireM3u8);
      if (!track) continue;
      if (track.type === "AUDIO") {
        audioTracks.push(track);
      } else {
        subtitleTracks.push(track);
      }
      continue;
    }

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseHlsAttributes(line.slice("#EXT-X-STREAM-INF:".length));
      // Per RFC-8216 Section 4.3.4.2, the variant URI is the next non-blank, non-comment line.
      let uriLine: string | null = null;
      for (let j = i + 1; j < lines.length; j++) {
        const candidate = lines[j].trim();
        if (!candidate) continue;
        if (candidate.startsWith("#")) {
          // Stop if another tag starts before a URI line appears.
          if (candidate.startsWith("#EXT-X-STREAM-INF:") || candidate.startsWith("#EXT-X-MEDIA:")) {
            break;
          }
          continue;
        }
        uriLine = candidate;
        i = j;
        break;
      }
      if (!uriLine) continue;

      const resolution = parseResolution(attrs.RESOLUTION);
      variants.push({
        uri: resolveSafeHlsUrl(uriLine, safeMasterUrl, requireM3u8),
        bandwidth: parsePositiveInt(attrs.BANDWIDTH),
        averageBandwidth: parsePositiveInt(attrs["AVERAGE-BANDWIDTH"]),
        width: resolution?.width ?? null,
        height: resolution?.height ?? null,
        codecs: attrs.CODECS?.trim() || null,
        audioGroupId: attrs.AUDIO?.trim() || null,
        subtitlesGroupId: attrs.SUBTITLES?.trim() || null,
      });
    }
  }

  return {
    masterUrl: safeMasterUrl,
    audioTracks,
    subtitleTracks,
    variants,
  };
}
