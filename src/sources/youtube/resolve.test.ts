import { afterEach, describe, expect, it, vi } from "vitest";
import { EpisodeType, type ApiResultItem, type MatchedEpisodeInfo } from "@/types";
import { parseJobSpec, serializeJobSpec } from "@/lib/job-spec";
import { itemForRendition, renditionSelector, selectRenditions } from "@/lib/rendition-quality";
import { youtubeSelectionSchema, youtubeWatchUrl } from "@/lib/youtube-source";
import { generateMovieTitle, generateTitle, renditionSuffix } from "@/matching/release-title";
import {
  generateGenericRssItems,
  generateMovieRssItems,
  generateRssItems,
} from "@/protocol/newznab/item-builder";
import { createUiNzbDownloads } from "@/protocol/ui-nzb";
import { parseNzbContent } from "@/protocol/nzb-release";
import { syntheticYoutubeExpectations, syntheticYoutubeSource } from "@/../tests/fixtures/youtube";

const readYoutubeMediaMetadataMock = vi.hoisted(() => vi.fn());
vi.mock("./metadata", () => ({
  readYoutubeMediaMetadata: readYoutubeMediaMetadataMock,
}));

import { resolveYoutubeMedia, YoutubeResolutionError } from "./resolve";
import { verifyYoutubeAudio, youtubeMediaIdentity } from "./audio";

const VIDEO_ID = "abcdefghijk";
const CHANNEL_ID = "UCaaaaaaaaaaaaaaaaaaaaaa";
const FUTURE_EXPIRE = Math.floor(Date.now() / 1000) + 3600;

function cdnUrl(tag: string): string {
  return `https://rr1---sn-synthetic.googlevideo.com/videoplayback?expire=${FUTURE_EXPIRE}&itag=${tag}`;
}

function makeYtItem(
  selection: ReturnType<typeof youtubeSelectionSchema.parse>,
  selections?: ReturnType<typeof youtubeSelectionSchema.parse>[]
): ApiResultItem {
  const base = syntheticYoutubeSource();
  const primary = { ...base, selection };
  const url = youtubeWatchUrl(primary);
  const fingerprint = youtubeMediaIdentity(primary);
  return {
    channel: "YouTube",
    topic: "Synthetic series",
    title: "Staffel 1, Folge 1: Testfolge",
    description: "Synthetic YouTube test item",
    filmlisteTimestamp: 1_700_000_000,
    duration: selection.duration,
    size: 0,
    audioLanguage: selection.language,
    sourceProviderId: "youtube",
    sourceRef: primary,
    sourceRenditions: selections?.map((sel) => ({ ...base, selection: sel })),
    sourceAssetFingerprint: fingerprint,
    sourceVideoDimensions: [{ url, width: selection.width, height: selection.height }],
    sourceAudioEvidence: {
      provider: "youtube",
      videoId: primary.videoId,
      channelId: primary.channelId,
      language: selection.language,
      mediaIdentity: fingerprint,
      selection,
    },
    url_website: url,
    url_video: "",
    url_video_low: "",
    url_video_hd: "",
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("YouTube media resolution, Cinemascope buckets, and VP9/AV1 codec contract (F4.2)", () => {
  it("accepts Cinemascope 1920x800 (1080p) and 1280x536 (720p) and deduplicates 2560x1440 + 1920x1080 into one 1080p bucket", async () => {
    readYoutubeMediaMetadataMock.mockResolvedValueOnce({
      id: VIDEO_ID,
      channel_id: CHANNEL_ID,
      duration: 1800,
      availability: "public",
      formats: [
        {
          format_id: "140-1",
          url: cdnUrl("140-1"),
          protocol: "https",
          vcodec: "none",
          acodec: "mp4a.40.2",
          language: "de",
          audio_channels: 2,
          abr: 128,
          filesize: 28_000_000,
        },
        // 2560x1440 VP9 and 1920x1080 H264 both map to the 1080p bucket; H264 wins same bucket
        {
          format_id: "271",
          url: cdnUrl("271"),
          protocol: "https",
          vcodec: "vp09.00.50.08",
          acodec: "none",
          width: 2560,
          height: 1440,
          fps: 30,
          filesize: 450_000_000,
        },
        {
          format_id: "137",
          url: cdnUrl("137"),
          protocol: "https",
          vcodec: "avc1.640028",
          acodec: "none",
          width: 1920,
          height: 1080,
          fps: 25,
          filesize: 320_000_000,
        },
        // Cinemascope 720p
        {
          format_id: "136",
          url: cdnUrl("136"),
          protocol: "https",
          vcodec: "avc1.4d401f",
          acodec: "none",
          width: 1280,
          height: 536,
          fps: 25,
          filesize: 150_000_000,
        },
      ],
    });

    const resolved = await resolveYoutubeMedia(
      { videoId: VIDEO_ID, channelId: CHANNEL_ID },
      new AbortController().signal
    );

    expect(resolved.selection).toMatchObject({
      videoFormat: "137",
      audioFormat: "140-1",
      vcodec: "h264",
      acodec: "aac",
      width: 1920,
      height: 1080,
    });
    expect(resolved.selections).toHaveLength(2);
    expect(resolved.selections?.map((s) => `${s.width}x${s.height}:${s.vcodec}`)).toEqual([
      "1920x1080:h264",
      "1280x536:h264",
    ]);

    // Cinemascope 1920x800 without 1920x1080 is accepted as 1080p and yields valid selectors
    readYoutubeMediaMetadataMock.mockResolvedValueOnce({
      id: VIDEO_ID,
      channel_id: CHANNEL_ID,
      duration: 1800,
      availability: "public",
      formats: [
        {
          format_id: "140-1",
          url: cdnUrl("140-1"),
          protocol: "https",
          vcodec: "none",
          acodec: "mp4a.40.2",
          language: "de",
          audio_channels: 2,
          abr: 128,
        },
        {
          format_id: "137-scope",
          url: cdnUrl("137-scope"),
          protocol: "https",
          vcodec: "avc1.640028",
          acodec: "none",
          width: 1920,
          height: 800,
          fps: 24,
        },
        {
          format_id: "136-scope",
          url: cdnUrl("136-scope"),
          protocol: "https",
          vcodec: "avc1.4d401f",
          acodec: "none",
          width: 1280,
          height: 536,
          fps: 24,
        },
      ],
    });
    const scope = await resolveYoutubeMedia(
      { videoId: VIDEO_ID, channelId: CHANNEL_ID },
      new AbortController().signal
    );
    expect(scope.selection.width).toBe(1920);
    expect(scope.selection.height).toBe(800);

    const item = makeYtItem(scope.selection, scope.selections);
    const allRenditions = selectRenditions(item, "all", false);
    expect(allRenditions.map((r) => `${r.quality}:${r.field}`)).toEqual([
      "1080p:url_video_hd",
      "720p:url_video",
    ]);
    expect(allRenditions.map((r) => renditionSelector(r))).toEqual(["1080p", "720p"]);
    const best = selectRenditions(item, "best", false);
    expect(best).toHaveLength(1);
    expect(best[0].quality).toBe("1080p");
    expect("sourceRef" in best[0] && best[0].sourceRef.selection.videoFormat).toBe("137-scope");

    // 2560x1440 VP9 wins 1080p bucket when no h264 1080p is present
    readYoutubeMediaMetadataMock.mockResolvedValueOnce({
      id: VIDEO_ID,
      channel_id: CHANNEL_ID,
      duration: 1800,
      availability: "public",
      formats: [
        {
          format_id: "140-1",
          url: cdnUrl("140-1"),
          protocol: "https",
          vcodec: "none",
          acodec: "mp4a.40.2",
          language: "de",
          audio_channels: 2,
          abr: 128,
        },
        {
          format_id: "271",
          url: cdnUrl("271"),
          protocol: "https",
          vcodec: "vp09.00.50.08",
          acodec: "none",
          width: 2560,
          height: 1440,
        },
        {
          format_id: "248",
          url: cdnUrl("248"),
          protocol: "https",
          vcodec: "vp09.00.40.08",
          acodec: "none",
          width: 1920,
          height: 1080,
        },
      ],
    });
    const qhd = await resolveYoutubeMedia(
      { videoId: VIDEO_ID, channelId: CHANNEL_ID },
      new AbortController().signal
    );
    expect(qhd.selection).toMatchObject({
      videoFormat: "271",
      width: 2560,
      height: 1440,
      vcodec: "vp9",
    });
    expect(qhd.selections).toHaveLength(1);
  });

  it("resolves 4K VP9/AV1 + Opus streams and emits factual release titles and Newznab codec attributes", async () => {
    readYoutubeMediaMetadataMock.mockResolvedValueOnce({
      id: VIDEO_ID,
      channel_id: CHANNEL_ID,
      duration: 2400,
      availability: "public",
      formats: [
        {
          format_id: "251-1",
          url: cdnUrl("251-1"),
          protocol: "https",
          vcodec: "none",
          acodec: "opus",
          language: "de",
          audio_channels: 2,
          abr: 160,
          filesize: 42_000_000,
        },
        {
          format_id: "313",
          url: cdnUrl("313"),
          protocol: "https",
          vcodec: "vp09.00.51.08",
          acodec: "none",
          width: 3840,
          height: 2160,
          fps: 30,
          filesize: 1_200_000_000,
        },
        {
          format_id: "401",
          url: cdnUrl("401"),
          protocol: "https",
          vcodec: "av01.0.12M.08",
          acodec: "none",
          width: 3840,
          height: 2160,
          fps: 30,
          filesize: 900_000_000,
        },
        {
          format_id: "137",
          url: cdnUrl("137"),
          protocol: "https",
          vcodec: "avc1.640028",
          acodec: "none",
          width: 1920,
          height: 1080,
          fps: 25,
          filesize: 320_000_000,
        },
      ],
    });

    const resolved = await resolveYoutubeMedia(
      { videoId: VIDEO_ID, channelId: CHANNEL_ID },
      new AbortController().signal
    );

    // 4K prefers VP9 over AV1 at equal 2160p bucket; 1080p alternative retains h264
    expect(resolved.selection).toMatchObject({
      videoFormat: "313",
      audioFormat: "251-1",
      vcodec: "vp9",
      acodec: "opus",
      width: 3840,
      height: 2160,
    });
    expect(resolved.selections).toHaveLength(2);
    expect(resolved.selections![1]).toMatchObject({
      videoFormat: "137",
      vcodec: "h264",
      acodec: "opus",
      width: 1920,
      height: 1080,
    });

    const item = makeYtItem(resolved.selection, resolved.selections);
    const matchInfo: MatchedEpisodeInfo = {
      item,
      showName: "Alpha Show",
      matchedTitle: "Alpha Show",
      tvdbId: 42,
      episode: {
        name: "Pilot",
        seasonNumber: 1,
        episodeNumber: 1,
        aired: new Date("2026-01-10T00:00:00Z"),
        runtime: 40,
      },
      seriesType: "standard",
      mediathekProgramme: {
        tvdbId: 42,
        topic: "Alpha Show",
        website: "https://example.invalid/programmes/alpha",
        source: { channel: "YouTube", title: "Alpha Show", season: 1, episode: 1 },
        target: { season: 1, episode: 1 },
      },
    };

    const rssItems = generateRssItems(matchInfo, "all", false);
    expect(rssItems).toHaveLength(2);
    expect(rssItems[0].title).toContain("2160p.WEB.VP9-MEDiATHEK");
    expect(rssItems[0].title).not.toContain("h264");
    expect(rssItems[0].attributes).toContainEqual({ name: "video", value: "vp9" });
    expect(rssItems[0].attributes).toContainEqual({ name: "audio", value: "opus" });
    expect(rssItems[1].title).toContain("1080p.WEB.h264-MEDiATHEK");
    expect(rssItems[1].attributes).toContainEqual({ name: "video", value: "h264" });
    expect(rssItems[1].attributes).toContainEqual({ name: "audio", value: "opus" });

    // UI NZB respects per-rendition codec for matched programmes
    const uiNzbs = createUiNzbDownloads(item, false, { runtime: 40 }, matchInfo);
    expect(parseNzbContent(uiNzbs["2160p"]!)?.title).toContain("2160p.WEB.VP9-MEDiATHEK");
    expect(parseNzbContent(uiNzbs["1080p"]!)?.title).toContain("1080p.WEB.h264-MEDiATHEK");

    // AV1 release tagging across movie, generic, and direct title helpers
    const av1Selection = youtubeSelectionSchema.parse({
      ...resolved.selection,
      videoFormat: "401",
      vcodec: "av1",
    });
    const av1Item = makeYtItem(av1Selection);
    const av1SourceRef =
      av1Item.sourceRef && "selection" in av1Item.sourceRef ? av1Item.sourceRef : undefined;
    const movieMeta = {
      tmdbId: 99,
      imdbId: null,
      title: "Demo Film",
      germanTitle: "Demo Film",
      productionYear: 2025,
      runtime: 90,
      releaseDate: "2025-05-01",
    };
    expect(renditionSuffix("2160p", "av1")).toBe("2160p.WEB.AV1-MEDiATHEK");
    expect(generateMovieTitle(movieMeta, "2160p", "av1")).toContain("2160p.WEB.AV1-MEDiATHEK");
    expect(
      generateTitle(
        {
          ...matchInfo,
          item: itemForRendition(av1Item, {
            url: av1Item.url_website,
            sourceRef: av1SourceRef,
          }),
        },
        "2160p",
        EpisodeType.Standard
      )
    ).toContain("2160p.WEB.AV1-MEDiATHEK");
    const [movieRss] = generateMovieRssItems(
      { item: av1Item, score: 100, titleMatch: "exact", durationDiff: 0, identityVerified: true },
      movieMeta,
      "all",
      false
    );
    expect(movieRss.title).toContain("2160p.WEB.AV1-MEDiATHEK");
    expect(movieRss.attributes).toContainEqual({ name: "video", value: "av1" });
    expect(movieRss.attributes).toContainEqual({ name: "audio", value: "opus" });

    const [genericRss] = generateGenericRssItems(av1Item, "all", false, "tv");
    expect(genericRss.title).toContain("2160p.WEB.AV1-MEDiATHEK");
    expect(genericRss.attributes).toContainEqual({ name: "video", value: "av1" });
  });

  it("loads historical job_spec_v1 YouTube specs without vcodec/acodec and rejects codec drift on verify", async () => {
    const legacySpec = syntheticYoutubeExpectations();
    expect(legacySpec.youtubeRef?.selection.vcodec).toBeUndefined();
    expect(legacySpec.youtubeRef?.selection.acodec).toBeUndefined();

    const roundtripped = parseJobSpec(serializeJobSpec(legacySpec));
    expect(roundtripped?.youtubeRef?.selection.videoFormat).toBe("137");
    expect(roundtripped?.youtubeRef?.selection.vcodec).toBeUndefined();

    const legacyRef = legacySpec.youtubeRef!;
    const legacyEvidence = {
      provider: "youtube" as const,
      videoId: legacyRef.videoId,
      channelId: legacyRef.channelId,
      language: "de",
      mediaIdentity: youtubeMediaIdentity(legacyRef),
      selection: legacyRef.selection,
    };

    // Matching H264 + AAC stream verifies cleanly for legacy job without vcodec/acodec
    readYoutubeMediaMetadataMock.mockResolvedValueOnce({
      id: legacyRef.videoId,
      channel_id: legacyRef.channelId,
      duration: 120,
      availability: "public",
      formats: [
        {
          format_id: "140-1",
          url: cdnUrl("140-1"),
          protocol: "https",
          vcodec: "none",
          acodec: "mp4a.40.2",
          language: "de",
          audio_channels: 2,
          abr: 128,
        },
        {
          format_id: "137",
          url: cdnUrl("137"),
          protocol: "https",
          vcodec: "avc1.640028",
          acodec: "none",
          width: 1280,
          height: 720,
        },
      ],
    });
    await expect(verifyYoutubeAudio(legacyEvidence, youtubeWatchUrl(legacyRef))).resolves.toEqual(
      legacyEvidence
    );

    // Codec drift (format 137 silently changed to vp09) must fail closed
    readYoutubeMediaMetadataMock.mockResolvedValueOnce({
      id: legacyRef.videoId,
      channel_id: legacyRef.channelId,
      duration: 120,
      availability: "public",
      formats: [
        {
          format_id: "140-1",
          url: cdnUrl("140-1"),
          protocol: "https",
          vcodec: "none",
          acodec: "mp4a.40.2",
          language: "de",
          audio_channels: 2,
          abr: 128,
        },
        {
          format_id: "137",
          url: cdnUrl("137"),
          protocol: "https",
          vcodec: "vp09.00.40.08",
          acodec: "none",
          width: 1280,
          height: 720,
        },
      ],
    });
    await expect(
      verifyYoutubeAudio(legacyEvidence, youtubeWatchUrl(legacyRef))
    ).rejects.toBeInstanceOf(YoutubeResolutionError);
  });
});
