import { z } from "zod";
import { readYoutubeMediaMetadata } from "./metadata";
import {
  computeKeepRangesFromSponsorSegments,
  fetchSponsorBlockSegments,
  sponsorBlockSegmentsToChapters,
  type MediaTimeRange,
  type SponsorBlockMode,
} from "./sponsorblock";
import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { normalizeLanguageIso639_1 } from "@/lib/languages";
import { resolutionBucket, resolutionRank } from "@/lib/rendition-quality";
import { getSetting } from "@/lib/settings";
import { youtubeChannelId, youtubeVideoId } from "@/lib/youtube-catalogue";
import {
  youtubeSelectionSchema,
  type YoutubeAudioCodec,
  type YoutubeSelection,
  type YoutubeVideoCodec,
} from "@/lib/youtube-source";
import type { MkvContainerMetadata } from "@/types/provider";
import type { SourceAudioTrack, SourceSubtitleTrack } from "../types";

export class YoutubeResolutionError extends Error {
  constructor() {
    super("YouTube media identity, rendition or audio is unconfirmed");
    this.name = "YoutubeResolutionError";
  }
}

export interface YoutubeSecondaryAudioStream {
  url: string;
  language: string;
  formatId: string;
  acodec: YoutubeAudioCodec;
  filesize?: number;
  channels?: number;
}

export interface ResolveYoutubeMediaOptions {
  /** Override `youtube.allowAgeRestricted` (default reads DB setting, failing closed to `false`). */
  allowAgeRestricted?: boolean;
  /** Allow `availability: "unlisted"` for explicitly bound registry entries (default `true`). */
  allowUnlisted?: boolean;
  /** Only actual transfers opt into SponsorBlock lookup; background enrichment stays at 0 calls. */
  includeSponsorBlock?: boolean;
  /** Override `youtube.sponsorblock.mode` (default reads DB setting, failing closed to `"off"`). */
  sponsorBlockMode?: SponsorBlockMode;
}

const format = z.object({
  format_id: z.string().min(1).max(80),
  url: z.string().max(16384),
  protocol: z.string().max(40),
  vcodec: z.string().min(1).max(100).nullish(),
  acodec: z.string().min(1).max(100).nullish(),
  width: z.number().int().positive().max(65536).nullish(),
  height: z.number().int().positive().max(65536).nullish(),
  language: z.string().max(35).nullish(),
  language_preference: z.number().finite().nullish(),
  format_note: z.string().max(200).nullish(),
  audio_channels: z.number().int().positive().max(32).nullish(),
  has_drm: z.boolean().nullish(),
  filesize: z.number().int().positive().nullish(),
  abr: z.number().finite().nonnegative().nullish(),
  fps: z.number().finite().nonnegative().nullish(),
});

const subtitleEntry = z.object({
  ext: z.string().max(20).optional(),
  url: z.string().max(16384).optional(),
  name: z.string().max(120).optional(),
});

const chapterEntry = z.object({
  start_time: z.number().finite().nonnegative(),
  end_time: z.number().finite().positive(),
  title: z.string().max(240).optional(),
});

const metadata = z.object({
  id: youtubeVideoId,
  channel_id: youtubeChannelId,
  duration: z.number().finite().positive().max(86400),
  is_live: z.boolean().optional(),
  live_status: z.string().max(40).optional(),
  age_limit: z.number().int().nonnegative().optional(),
  availability: z.string().max(40).optional(),
  upload_date: z.string().max(16).nullish(),
  description: z.string().max(8000).nullish(),
  channel: z.string().max(240).nullish(),
  uploader: z.string().max(240).nullish(),
  thumbnail: z.string().max(2048).nullish(),
  chapters: z.array(chapterEntry).max(200).nullish(),
  formats: z.array(format).min(1).max(1000),
  // Strictly editorial `subtitles` only — `automatic_captions` are intentionally never read.
  subtitles: z.record(z.string().max(35), z.array(subtitleEntry)).optional(),
});

/** Only HTTPS media on YouTube's own CDN; redirects and arbitrary extractor URLs are not transfers. */
function youtubeCdnUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.googlevideo\.com$/.test(url.hostname) ||
      url.pathname !== "/videoplayback" ||
      url.hash
    )
      throw Error();
    const expires = url.searchParams.get("expire");
    if (!expires || !/^\d+$/.test(expires) || Number(expires) * 1000 <= Date.now() + 60000)
      throw Error();
    return url.href;
  } catch {
    throw new YoutubeResolutionError();
  }
}

function trackIdentity(value: z.infer<typeof format>): string {
  // yt-dlp's format ID includes the selected audio-track identity (e.g. 140-1).
  // Keep it verbatim; language labels or playlist position never choose a track.
  return value.format_id;
}

function normalizeYoutubeVideoCodec(vcodec: string): YoutubeVideoCodec | null {
  if (/^(?:avc1(?:\.[a-z0-9.]+)?|h264)$/i.test(vcodec)) return "h264";
  if (/^(?:vp0?9(?:\.[a-z0-9.]+)?)$/i.test(vcodec)) return "vp9";
  if (/^(?:av01(?:\.[a-z0-9.]+)?|av1)$/i.test(vcodec)) return "av1";
  return null;
}

function normalizeYoutubeAudioCodec(acodec: string): YoutubeAudioCodec | null {
  if (/^(?:mp4a(?:\.[a-z0-9.]+)?|aac)$/i.test(acodec)) return "aac";
  if (/^opus$/i.test(acodec)) return "opus";
  return null;
}

function videoCodecRank(codec: YoutubeVideoCodec): number {
  switch (codec) {
    case "h264":
      return 3;
    case "vp9":
      return 2;
    case "av1":
      return 1;
  }
}

function audioCodecRank(codec: YoutubeAudioCodec): number {
  return codec === "aac" ? 2 : 1;
}

/** Accept only explicit ISO-639-1 audio/subtitle language codes; never `und`, `mul`, `zxx`, or `multi`. */
function normalizeYoutubeLanguage(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const primary = trimmed.split(/[-_]/, 1)[0];
  if (["und", "mul", "zxx", "multi"].includes(primary)) return null;
  const canonical = normalizeLanguageIso639_1(trimmed);
  if (!canonical || !/^[a-z]{2}$/.test(canonical)) return null;
  return canonical;
}

function isValidEditorialSubtitleUrl(raw: string | undefined): raw is string {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !isPrivateOrLoopbackHostname(url.hostname) &&
      !/\.m3u8$/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

const MAX_YOUTUBE_SUBTITLE_TRACKS = 6;
const EDITORIAL_SUBTITLE_FORMAT_RANK: Record<"vtt" | "ttml" | "srt", number> = {
  vtt: 3,
  ttml: 2,
  srt: 1,
};

function parseEditorialSubtitleFormat(ext: string | undefined): "vtt" | "ttml" | "srt" | null {
  const lower = ext?.trim().toLowerCase();
  if (lower === "vtt" || lower === "ttml" || lower === "srt") return lower;
  return null;
}

/**
 * Extract up to 6 editorial VTT/TTML/SRT subtitle tracks (`raw.subtitles` only; never
 * `automatic_captions`). Prefers non-SDH tracks and `vtt > ttml > srt` per language.
 */
function extractEditorialYoutubeSubtitles(
  rawSubtitles: z.infer<typeof metadata>["subtitles"],
  selectedAudioLanguage: string
): SourceSubtitleTrack[] {
  if (!rawSubtitles) return [];
  const byLanguage = new Map<string, SourceSubtitleTrack>();
  for (const [rawLang, entries] of Object.entries(rawSubtitles)) {
    const lang = normalizeYoutubeLanguage(rawLang);
    if (!lang) continue;
    for (const entry of entries) {
      const subFormat = parseEditorialSubtitleFormat(entry.ext);
      if (!subFormat) continue;
      if (!isValidEditorialSubtitleUrl(entry.url)) continue;
      const hearingImpaired =
        /\b(?:sdh|cc|closed caption|hörgeschädigt|hoergesch|hard of hearing)\b/i.test(
          entry.name ?? ""
        );
      const track: SourceSubtitleTrack = {
        url: entry.url,
        language: lang,
        format: subFormat,
        ...(hearingImpaired ? { hearingImpaired: true } : {}),
        ...(entry.name?.trim() ? { label: entry.name.trim() } : {}),
      };
      const existing = byLanguage.get(lang);
      if (!existing) {
        byLanguage.set(lang, track);
        continue;
      }
      const existingSdh = Boolean(existing.hearingImpaired);
      const nextSdh = Boolean(track.hearingImpaired);
      const existingRank =
        EDITORIAL_SUBTITLE_FORMAT_RANK[existing.format as "vtt" | "ttml" | "srt"] ?? 0;
      const nextRank = EDITORIAL_SUBTITLE_FORMAT_RANK[subFormat];
      if ((existingSdh && !nextSdh) || (existingSdh === nextSdh && nextRank > existingRank)) {
        byLanguage.set(lang, track);
      }
    }
  }
  const priority = (lang: string): number => {
    if (lang === "de") return 0;
    if (lang === selectedAudioLanguage) return 1;
    return 2;
  };
  return [...byLanguage.values()]
    .sort(
      (a, b) => priority(a.language) - priority(b.language) || a.language.localeCompare(b.language)
    )
    .slice(0, MAX_YOUTUBE_SUBTITLE_TRACKS);
}

async function readAllowAgeRestricted(override?: boolean): Promise<boolean> {
  if (override !== undefined) return override;
  try {
    return (await getSetting("youtube.allowAgeRestricted")) === "true";
  } catch {
    return false;
  }
}

async function readSponsorBlockMode(override?: SponsorBlockMode): Promise<SponsorBlockMode> {
  if (override !== undefined) return override;
  try {
    const raw = await getSetting("youtube.sponsorblock.mode");
    return raw === "chapters" || raw === "remove" ? raw : "off";
  } catch {
    return "off";
  }
}

/** One resolver for background facts and accepted transfers. Selection never falls back after rotation. */
export async function resolveYoutubeMedia(
  identity: { videoId: string; channelId: string },
  signal: AbortSignal,
  expected?: YoutubeSelection,
  options?: ResolveYoutubeMediaOptions
): Promise<{
  selection: YoutubeSelection;
  selections?: YoutubeSelection[];
  originalVersion: boolean;
  subtitleTracks: SourceSubtitleTrack[];
  audioTracks?: SourceAudioTrack[];
  secondaryAudio?: YoutubeSecondaryAudioStream;
  containerMeta?: Partial<MkvContainerMetadata>;
  sponsorBlockMode?: SponsorBlockMode;
  sponsorKeepRanges?: MediaTimeRange[];
  videoUrl: string;
  audioUrl: string;
  size: number;
}> {
  signal.throwIfAborted();
  let validVideoId: string;
  try {
    validVideoId = youtubeVideoId.parse(identity.videoId);
  } catch {
    throw new YoutubeResolutionError();
  }
  const [allowAgeRestricted, sponsorBlockMode] = await Promise.all([
    readAllowAgeRestricted(options?.allowAgeRestricted),
    options?.includeSponsorBlock
      ? readSponsorBlockMode(options.sponsorBlockMode)
      : Promise.resolve<SponsorBlockMode>("off"),
  ]);
  const allowUnlisted = options?.allowUnlisted ?? true;

  // Fetch metadata outside the YoutubeResolutionError catch so operational/config/DB/proxy/
  // timeout/abort faults propagate unchanged instead of poisoning DB with 1h `unavailable` rows.
  const rawMetadata = await readYoutubeMediaMetadata(validVideoId, signal);
  let resolvedResult: {
    selection: YoutubeSelection;
    selections?: YoutubeSelection[];
    originalVersion: boolean;
    subtitleTracks: SourceSubtitleTrack[];
    audioTracks?: SourceAudioTrack[];
    secondaryAudio?: YoutubeSecondaryAudioStream;
    containerMeta?: Partial<MkvContainerMetadata>;
    videoUrl: string;
    audioUrl: string;
    size: number;
  };
  try {
    signal.throwIfAborted();
    const raw = metadata.parse(rawMetadata);
    const allowedAvailability = allowUnlisted ? ["public", "unlisted"] : ["public"];
    if (
      raw.id !== identity.videoId ||
      raw.channel_id !== identity.channelId ||
      raw.is_live ||
      (raw.live_status && !["not_live", "was_live"].includes(raw.live_status)) ||
      (!allowAgeRestricted && (raw.age_limit ?? 0) > 0) ||
      (raw.availability && !allowedAvailability.includes(raw.availability))
    )
      throw Error();
    const unique = new Set<string>();
    for (const row of raw.formats) {
      if (unique.has(row.format_id)) throw Error();
      unique.add(row.format_id);
    }
    const safe = raw.formats.filter(
      (row) =>
        !row.has_drm &&
        row.protocol === "https" &&
        typeof row.vcodec === "string" &&
        typeof row.acodec === "string" &&
        row.vcodec !== "unknown" &&
        row.acodec !== "unknown"
    );
    const audios = safe.filter(
      (row) =>
        row.vcodec === "none" &&
        normalizeYoutubeAudioCodec(row.acodec!) !== null &&
        normalizeYoutubeLanguage(row.language) !== null &&
        row.audio_channels &&
        !/\b(?:audio description|descriptive|audiodeskription|drc)\b/i.test(row.format_note ?? "")
    );
    const videos = safe.filter(
      (row) =>
        normalizeYoutubeVideoCodec(row.vcodec!) !== null &&
        row.acodec === "none" &&
        row.width &&
        row.height &&
        resolutionBucket(row.width, row.height) !== "UNKNOWN"
    );
    const sortAudios = (list: typeof audios) =>
      [...list].sort(
        (a, b) =>
          (b.language_preference ?? 0) - (a.language_preference ?? 0) ||
          audioCodecRank(normalizeYoutubeAudioCodec(b.acodec!)!) -
            audioCodecRank(normalizeYoutubeAudioCodec(a.acodec!)!) ||
          (b.abr ?? 0) - (a.abr ?? 0) ||
          a.format_id.localeCompare(b.format_id)
      );
    const germanAudios = audios.filter((row) => isGermanLanguageCode(row.language));
    const audio = expected
      ? audios.find(
          (row) =>
            row.format_id === expected.audioFormat && trackIdentity(row) === expected.audioTrack
        )
      : sortAudios(germanAudios.length > 0 ? germanAudios : audios)[0];
    const video = expected
      ? videos.find((row) => row.format_id === expected.videoFormat)
      : videos.sort(
          (a, b) =>
            resolutionRank(resolutionBucket(b.width!, b.height!)) -
              resolutionRank(resolutionBucket(a.width!, a.height!)) ||
            videoCodecRank(normalizeYoutubeVideoCodec(b.vcodec!)!) -
              videoCodecRank(normalizeYoutubeVideoCodec(a.vcodec!)!) ||
            b.width! - a.width! ||
            b.height! - a.height! ||
            (b.fps ?? 0) - (a.fps ?? 0) ||
            a.format_id.localeCompare(b.format_id)
        )[0];
    if (!audio || !video) throw Error();
    const resolvedLanguage = normalizeYoutubeLanguage(audio.language);
    if (!resolvedLanguage) throw Error();
    const resolvedVcodec = normalizeYoutubeVideoCodec(video.vcodec!)!;
    const resolvedAcodec = normalizeYoutubeAudioCodec(audio.acodec!)!;
    const selection = youtubeSelectionSchema.parse({
      videoFormat: video.format_id,
      audioFormat: audio.format_id,
      audioTrack: trackIdentity(audio),
      language: resolvedLanguage,
      width: video.width,
      height: video.height,
      duration: raw.duration,
      vcodec: resolvedVcodec,
      acodec: resolvedAcodec,
    });
    if (
      expected &&
      (selection.videoFormat !== expected.videoFormat ||
        selection.audioFormat !== expected.audioFormat ||
        selection.audioTrack !== expected.audioTrack ||
        selection.language !== expected.language ||
        selection.width !== expected.width ||
        selection.height !== expected.height ||
        selection.vcodec !== (expected.vcodec ?? "h264") ||
        selection.acodec !== (expected.acodec ?? "aac") ||
        Math.abs(selection.duration - expected.duration) > 5)
    )
      throw Error();
    const videoUrl = youtubeCdnUrl(video.url),
      audioUrl = youtubeCdnUrl(audio.url);
    const subtitleTracks = extractEditorialYoutubeSubtitles(raw.subtitles, selection.language);
    const originalVersion = !isGermanLanguageCode(selection.language);

    // Optional verified original-language secondary audio track when primary is German.
    let secondaryAudio: YoutubeSecondaryAudioStream | undefined;
    if (!originalVersion) {
      const ovCandidates = sortAudios(
        audios.filter(
          (row) =>
            row.format_id !== audio.format_id &&
            !isGermanLanguageCode(row.language) &&
            normalizeYoutubeLanguage(row.language) !== null
        )
      );
      for (const candidate of ovCandidates) {
        try {
          const secondaryUrl = youtubeCdnUrl(candidate.url);
          const candidateLang = normalizeYoutubeLanguage(candidate.language)!;
          secondaryAudio = {
            url: secondaryUrl,
            language: candidateLang,
            formatId: candidate.format_id,
            acodec: normalizeYoutubeAudioCodec(candidate.acodec!)!,
            ...(candidate.filesize ? { filesize: candidate.filesize } : {}),
            ...(candidate.audio_channels ? { channels: candidate.audio_channels } : {}),
          };
          break;
        } catch {
          continue;
        }
      }
    }

    const audioTracks: SourceAudioTrack[] = [
      {
        language: selection.language,
        kind: originalVersion ? "original" : "standard",
        codec: resolvedAcodec,
        ...(audio.audio_channels ? { channels: audio.audio_channels } : {}),
      },
    ];
    if (secondaryAudio) {
      audioTracks.push({
        language: secondaryAudio.language,
        kind: "original",
        codec: secondaryAudio.acodec,
        ...(secondaryAudio.channels ? { channels: secondaryAudio.channels } : {}),
      });
    }

    const selections: YoutubeSelection[] = [selection];
    if (!expected) {
      // One bounded extractor reply supplies each measured resolution bucket (max 5).
      // Accepted transfers still resolve one exact frozen format and never fall back.
      const seenBuckets = new Set([resolutionBucket(selection.width, selection.height)]);
      for (const alternative of videos) {
        const bucket = resolutionBucket(alternative.width!, alternative.height!);
        if (bucket === "UNKNOWN" || seenBuckets.has(bucket)) continue;
        try {
          youtubeCdnUrl(alternative.url);
        } catch {
          continue;
        }
        const alternativeVcodec = normalizeYoutubeVideoCodec(alternative.vcodec!)!;
        selections.push(
          youtubeSelectionSchema.parse({
            ...selection,
            videoFormat: alternative.format_id,
            width: alternative.width,
            height: alternative.height,
            vcodec: alternativeVcodec,
          })
        );
        seenBuckets.add(bucket);
      }
    }
    signal.throwIfAborted();
    const uploadDate =
      typeof raw.upload_date === "string" && /^\d{8}$/.test(raw.upload_date)
        ? `${raw.upload_date.slice(0, 4)}-${raw.upload_date.slice(4, 6)}-${raw.upload_date.slice(6, 8)}`
        : undefined;
    const ytChannel = raw.channel?.trim() || raw.uploader?.trim() || undefined;
    const ytDescription = raw.description?.trim() || undefined;
    const ytThumbnail =
      raw.thumbnail && /^https:\/\//i.test(raw.thumbnail) && !/\s/.test(raw.thumbnail)
        ? raw.thumbnail
        : undefined;
    const ytChapters = raw.chapters
      ?.filter((ch) => ch.end_time > ch.start_time && ch.title?.trim())
      .map((ch) => ({
        startMs: Math.round(ch.start_time * 1000),
        endMs: Math.round(ch.end_time * 1000),
        title: ch.title!.trim(),
      }));
    const containerMeta =
      uploadDate || ytChannel || ytDescription || ytThumbnail || ytChapters?.length
        ? {
            ...(uploadDate ? { date: uploadDate } : {}),
            ...(ytChannel ? { broadcaster: ytChannel } : {}),
            ...(ytDescription ? { description: ytDescription } : {}),
            ...(ytThumbnail ? { thumbnailUrl: ytThumbnail } : {}),
            ...(ytChapters?.length ? { chapters: ytChapters } : {}),
          }
        : undefined;
    resolvedResult = {
      selection,
      ...(expected ? {} : { selections }),
      originalVersion,
      subtitleTracks,
      audioTracks,
      ...(secondaryAudio ? { secondaryAudio } : {}),
      ...(containerMeta ? { containerMeta } : {}),
      videoUrl,
      audioUrl,
      size: (video.filesize ?? 0) + (audio.filesize ?? 0),
    };
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    throw new YoutubeResolutionError();
  }

  // Opt-in SponsorBlock enrichment runs strictly during transfers (`includeSponsorBlock: true`)
  // and makes 0 HTTP requests when `youtube.sponsorblock.mode === "off"` (the default).
  if (sponsorBlockMode !== "off") {
    const segments = await fetchSponsorBlockSegments(validVideoId, signal);
    if (sponsorBlockMode === "chapters" && segments.length > 0) {
      const sbChapters = sponsorBlockSegmentsToChapters(segments);
      const mergedChapters = [
        ...(resolvedResult.containerMeta?.chapters ?? []),
        ...sbChapters,
      ].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
      resolvedResult = {
        ...resolvedResult,
        containerMeta: {
          ...resolvedResult.containerMeta,
          chapters: mergedChapters,
        },
      };
      return { ...resolvedResult, sponsorBlockMode };
    }
    if (sponsorBlockMode === "remove" && segments.length > 0) {
      const sponsorKeepRanges = computeKeepRangesFromSponsorSegments(
        resolvedResult.selection.duration,
        segments
      );
      return {
        ...resolvedResult,
        sponsorBlockMode,
        ...(sponsorKeepRanges.length > 0 ? { sponsorKeepRanges } : {}),
      };
    }
    return { ...resolvedResult, sponsorBlockMode };
  }

  return resolvedResult;
}
