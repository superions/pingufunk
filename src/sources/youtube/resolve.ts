import { z } from "zod";
import { readYoutubeMediaMetadata } from "./metadata";
import { isGermanLanguageCode } from "@/lib/language-policy";
import { resolutionBucket, resolutionRank } from "@/lib/rendition-quality";
import { youtubeChannelId, youtubeVideoId } from "@/lib/youtube-catalogue";
import {
  youtubeSelectionSchema,
  type YoutubeAudioCodec,
  type YoutubeSelection,
  type YoutubeVideoCodec,
} from "@/lib/youtube-source";

export class YoutubeResolutionError extends Error {
  constructor() {
    super("YouTube media identity, rendition or audio is unconfirmed");
  }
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
const metadata = z.object({
  id: youtubeVideoId,
  channel_id: youtubeChannelId,
  duration: z.number().finite().positive().max(86400),
  is_live: z.boolean().optional(),
  live_status: z.string().max(40).optional(),
  age_limit: z.number().int().nonnegative().optional(),
  availability: z.string().max(40).optional(),
  formats: z.array(format).min(1).max(1000),
});
/** Only HTTPS media on YouTube's own CDN; redirects and arbitrary extractor URLs are not transfers. */
export function youtubeCdnUrl(raw: string): string {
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
/** One resolver for background facts and accepted transfers. Selection never falls back after rotation. */
export async function resolveYoutubeMedia(
  identity: { videoId: string; channelId: string },
  signal: AbortSignal,
  expected?: YoutubeSelection
): Promise<{
  selection: YoutubeSelection;
  selections?: YoutubeSelection[];
  videoUrl: string;
  audioUrl: string;
  size: number;
}> {
  try {
    signal.throwIfAborted();
    const raw = metadata.parse(
      await readYoutubeMediaMetadata(youtubeVideoId.parse(identity.videoId), signal)
    );
    if (
      raw.id !== identity.videoId ||
      raw.channel_id !== identity.channelId ||
      raw.is_live ||
      (raw.live_status && !["not_live", "was_live"].includes(raw.live_status)) ||
      (raw.age_limit ?? 0) > 0 ||
      (raw.availability && raw.availability !== "public")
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
        row.language &&
        isGermanLanguageCode(row.language) &&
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
    const audio = expected
      ? audios.find(
          (row) =>
            row.format_id === expected.audioFormat && trackIdentity(row) === expected.audioTrack
        )
      : audios.sort(
          (a, b) =>
            audioCodecRank(normalizeYoutubeAudioCodec(b.acodec!)!) -
              audioCodecRank(normalizeYoutubeAudioCodec(a.acodec!)!) ||
            (b.abr ?? 0) - (a.abr ?? 0) ||
            a.format_id.localeCompare(b.format_id)
        )[0];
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
    const resolvedVcodec = normalizeYoutubeVideoCodec(video.vcodec!)!;
    const resolvedAcodec = normalizeYoutubeAudioCodec(audio.acodec!)!;
    const selection = youtubeSelectionSchema.parse({
      videoFormat: video.format_id,
      audioFormat: audio.format_id,
      audioTrack: trackIdentity(audio),
      language: "de",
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
    return {
      selection,
      ...(expected ? {} : { selections }),
      videoUrl,
      audioUrl,
      size: (video.filesize ?? 0) + (audio.filesize ?? 0),
    };
  } catch {
    throw new YoutubeResolutionError();
  }
}
