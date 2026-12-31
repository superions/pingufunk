import { afterEach, describe, expect, it, vi } from "vitest";
import { EpisodeType, type ApiResultItem, type MatchedEpisodeInfo } from "@/types";
import { buildReleaseJobSpec, parseJobSpec, serializeJobSpec } from "@/lib/job-spec";
import { selectLanguageVariants } from "@/lib/language-editions";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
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
import { applyLiveFacts, applyStoredFacts } from "@/sources/facts-hydration";
import { syntheticYoutubeExpectations, syntheticYoutubeSource } from "@/../tests/fixtures/youtube";

const readYoutubeMediaMetadataMock = vi.hoisted(() => vi.fn());
vi.mock("./metadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./metadata")>()),
  readYoutubeMediaMetadata: readYoutubeMediaMetadataMock,
}));

import { YoutubeMetadataError } from "./metadata";
import { resolveYoutubeMedia, YoutubeResolutionError } from "./resolve";
import { youtubeMediaIdentity } from "./audio";
import { youtubeSource } from "./index";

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
    const allRenditions = selectRenditions(item, "all");
    expect(allRenditions.map((r) => `${r.quality}:${r.field}`)).toEqual([
      "1080p:url_video_hd",
      "720p:url_video",
    ]);
    expect(allRenditions.map((r) => renditionSelector(r))).toEqual(["1080p", "720p"]);
    const best = selectRenditions(item, "best");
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

    const rssItems = generateRssItems(matchInfo, "all");
    expect(rssItems).toHaveLength(2);
    expect(rssItems[0].title).toContain("2160p.WEB.VP9-MEDiATHEK");
    expect(rssItems[0].title).not.toContain("h264");
    expect(rssItems[0].attributes).toContainEqual({ name: "video", value: "vp9" });
    expect(rssItems[0].attributes).toContainEqual({ name: "audio", value: "opus" });
    expect(rssItems[1].title).toContain("1080p.WEB.h264-MEDiATHEK");
    expect(rssItems[1].attributes).toContainEqual({ name: "video", value: "h264" });
    expect(rssItems[1].attributes).toContainEqual({ name: "audio", value: "opus" });

    // UI NZB respects per-rendition codec for matched programmes
    const uiNzbs = createUiNzbDownloads(item, { runtime: 40 }, matchInfo);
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
      "all"
    );
    expect(movieRss.title).toContain("2160p.WEB.AV1-MEDiATHEK");
    expect(movieRss.attributes).toContainEqual({ name: "video", value: "av1" });
    expect(movieRss.attributes).toContainEqual({ name: "audio", value: "opus" });

    const [genericRss] = generateGenericRssItems(av1Item, "all", "tv");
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
    await expect(
      resolveYoutubeMedia(legacyRef, new AbortController().signal, legacyRef.selection)
    ).resolves.toMatchObject({
      selection: expect.objectContaining({
        videoFormat: legacyRef.selection.videoFormat,
        audioFormat: legacyRef.selection.audioFormat,
        language: "de",
      }),
    });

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
      resolveYoutubeMedia(legacyRef, new AbortController().signal, legacyRef.selection)
    ).rejects.toBeInstanceOf(YoutubeResolutionError);
  });
});

describe("YouTube language policy parity and editorial VTT subtitles (F4.3)", () => {
  it("resolves non-German original audio honestly, enforces LanguagePolicy, and extracts only editorial VTT subtitles", async () => {
    readYoutubeMediaMetadataMock.mockResolvedValueOnce({
      id: VIDEO_ID,
      channel_id: CHANNEL_ID,
      duration: 1500,
      availability: "public",
      formats: [
        {
          format_id: "140-en",
          url: cdnUrl("140-en"),
          protocol: "https",
          vcodec: "none",
          acodec: "mp4a.40.2",
          language: "en-US",
          language_preference: 10,
          audio_channels: 2,
          abr: 128,
        },
        {
          format_id: "140-es",
          url: cdnUrl("140-es"),
          protocol: "https",
          vcodec: "none",
          acodec: "mp4a.40.2",
          language: "es",
          language_preference: -1,
          audio_channels: 2,
          abr: 128,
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
        },
      ],
      subtitles: {
        fr: [{ ext: "vtt", url: "https://timedtext.example.invalid/fr.vtt", name: "Français" }],
        de: [{ ext: "vtt", url: "https://timedtext.example.invalid/de.vtt", name: "Deutsch" }],
        en: [{ ext: "vtt", url: "https://timedtext.example.invalid/en.vtt", name: "English" }],
        es: [{ ext: "vtt", url: "https://timedtext.example.invalid/es.vtt", name: "Español" }],
        it: [{ ext: "vtt", url: "https://timedtext.example.invalid/it.vtt", name: "Italiano" }],
        nl: [{ ext: "vtt", url: "https://timedtext.example.invalid/nl.vtt", name: "Nederlands" }],
        pt: [{ ext: "vtt", url: "https://timedtext.example.invalid/pt.vtt", name: "Português" }],
        ja: [{ ext: "vtt", url: "http://insecure.example.invalid/ja.vtt", name: "Insecure" }],
        und: [{ ext: "vtt", url: "https://timedtext.example.invalid/und.vtt", name: "Unknown" }],
      },
      automatic_captions: {
        de: [{ ext: "vtt", url: "https://timedtext.example.invalid/auto-de.vtt", name: "Auto" }],
        ko: [{ ext: "vtt", url: "https://timedtext.example.invalid/auto-ko.vtt", name: "Auto" }],
      },
    });

    const baseIdentity = {
      version: 1 as const,
      family: "youtube" as const,
      videoId: VIDEO_ID,
      channelId: CHANNEL_ID,
      playlistId: "PLsynthetic123456",
      mappingRevision: "a".repeat(64),
      programme: { kind: "series" as const, targetId: 42, season: 1, episode: 1 },
      originalTitle: "English Original Episode",
    };
    const watchUrl = youtubeWatchUrl(baseIdentity);
    const rawItem: ApiResultItem = {
      channel: "YouTube",
      topic: "International Series",
      title: "Staffel 1, Folge 1: Pilot",
      description: "Synthetic English YouTube episode",
      filmlisteTimestamp: 1_700_000_000,
      duration: 1500,
      size: 0,
      sourceProviderId: "youtube",
      sourceRef: baseIdentity,
      url_website: watchUrl,
      url_video: "",
      url_video_low: "",
      url_video_hd: "",
    };

    const facts = await youtubeSource.enrich(rawItem, {});
    expect(facts).not.toBeNull();
    expect(facts!.audioLanguage).toBe("en");
    expect(facts!.originalVersion).toBe(true);
    expect(facts!.sourceAudioEvidence?.language).toBe("en");
    expect(facts!.subtitleTracks).toHaveLength(6);
    expect(facts!.subtitleTracks!.map((t) => t.language)).toEqual([
      "de",
      "en",
      "es",
      "fr",
      "it",
      "nl",
    ]);
    expect(facts!.subtitleTracks!.every((t) => !t.url.includes("auto-"))).toBe(true);
    expect(facts!.subtitleLanguages).toEqual(["de", "en", "es", "fr", "it", "nl"]);

    const hydrated = applyLiveFacts(rawItem, facts!);
    // English OV with German editorial VTT subtitles: rejected by default, allowed by includeGermanSubtitleOnly
    expect(selectLanguageVariants([hydrated], DEFAULT_LANGUAGE_POLICY)).toHaveLength(0);
    const allowedBySubs = selectLanguageVariants([hydrated], {
      ...DEFAULT_LANGUAGE_POLICY,
      includeGermanSubtitleOnly: true,
    });
    expect(allowedBySubs).toHaveLength(1);
    expect(allowedBySubs[0].audioLanguage).toBe("en");
    expect(allowedBySubs[0].originalVersion).toBe(true);

    // Pure English OV without German subtitles: rejected by default and includeGermanSubtitleOnly, allowed by includeOriginalAudio
    const ovWithoutGermanSubs: ApiResultItem = {
      ...hydrated,
      subtitleLanguage: undefined,
      subtitleLanguages: ["en"],
      sourceSubtitleTracks: hydrated.sourceSubtitleTracks?.filter((t) => t.language !== "de"),
    };
    expect(selectLanguageVariants([ovWithoutGermanSubs], DEFAULT_LANGUAGE_POLICY)).toHaveLength(0);
    expect(
      selectLanguageVariants([ovWithoutGermanSubs], {
        ...DEFAULT_LANGUAGE_POLICY,
        includeGermanSubtitleOnly: true,
      })
    ).toHaveLength(0);
    const allowedByOv = selectLanguageVariants([ovWithoutGermanSubs], {
      ...DEFAULT_LANGUAGE_POLICY,
      includeOriginalAudio: true,
    });
    expect(allowedByOv).toHaveLength(1);
    expect(allowedByOv[0].audioLanguage).toBe("en");
    expect(allowedByOv[0].originalVersion).toBe(true);

    const [rss] = generateGenericRssItems(hydrated, "all", "tv");
    expect(rss.title).toContain(".OV.");
    expect(rss.title).not.toContain("GERMAN");
    expect(rss.attributes).toContainEqual({ name: "language", value: "English" });
    expect(rss.attributes).toContainEqual({
      name: "subs",
      value: "German,English,Spanish,French,Italian,Dutch",
    });

    const spec = buildReleaseJobSpec(hydrated, watchUrl);
    expect(spec.audioLanguage).toBe("en");
    expect(spec.youtubeRef?.selection.language).toBe("en");

    const rehydrated = applyStoredFacts(
      rawItem,
      {
        urlHash: "0".repeat(64),
        sourceModule: "youtube",
        audioLanguage: facts!.audioLanguage,
        subtitleLanguagesJson: JSON.stringify(facts!.subtitleLanguages),
        originalVersion: facts!.originalVersion,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        width: facts!.width ?? null,
        height: facts!.height ?? null,
        availableUntil: null,
        extraJson: facts!.extraJson ?? null,
        status: "ok",
        enrichedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
      watchUrl
    );
    expect(rehydrated.sourceAudioEvidence?.language).toBe("en");
    const [rendition] = selectRenditions(rehydrated, "best");
    const narrowed = itemForRendition(rehydrated, rendition);
    expect(narrowed.sourceAudioEvidence?.language).toBe("en");
  });

  it("ignores automatic_captions completely and rejects und/mul/zxx audio tracks fail-closed", async () => {
    readYoutubeMediaMetadataMock.mockResolvedValueOnce({
      id: VIDEO_ID,
      channel_id: CHANNEL_ID,
      duration: 900,
      availability: "public",
      formats: [
        {
          format_id: "140-en",
          url: cdnUrl("140-en"),
          protocol: "https",
          vcodec: "none",
          acodec: "mp4a.40.2",
          language: "en",
          audio_channels: 2,
          abr: 128,
        },
        {
          format_id: "137",
          url: cdnUrl("137"),
          protocol: "https",
          vcodec: "avc1.640028",
          acodec: "none",
          width: 1920,
          height: 1080,
        },
      ],
      automatic_captions: {
        de: [
          {
            ext: "vtt",
            url: "https://timedtext.example.invalid/auto-de.vtt",
            name: "German (auto)",
          },
        ],
      },
    });

    const autoOnly = await resolveYoutubeMedia(
      { videoId: VIDEO_ID, channelId: CHANNEL_ID },
      new AbortController().signal
    );
    expect(autoOnly.selection.language).toBe("en");
    expect(autoOnly.originalVersion).toBe(true);
    expect(autoOnly.subtitleTracks).toEqual([]);

    const autoItem = makeYtItem(autoOnly.selection);
    autoItem.originalVersion = true;
    expect(
      selectLanguageVariants([autoItem], {
        ...DEFAULT_LANGUAGE_POLICY,
        includeGermanSubtitleOnly: true,
      })
    ).toHaveLength(0);

    readYoutubeMediaMetadataMock.mockResolvedValueOnce({
      id: VIDEO_ID,
      channel_id: CHANNEL_ID,
      duration: 900,
      availability: "public",
      formats: [
        {
          format_id: "140-und",
          url: cdnUrl("140-und"),
          protocol: "https",
          vcodec: "none",
          acodec: "mp4a.40.2",
          language: "und",
          audio_channels: 2,
          abr: 128,
        },
        {
          format_id: "137",
          url: cdnUrl("137"),
          protocol: "https",
          vcodec: "avc1.640028",
          acodec: "none",
          width: 1920,
          height: 1080,
        },
      ],
    });
    await expect(
      resolveYoutubeMedia(
        { videoId: VIDEO_ID, channelId: CHANNEL_ID },
        new AbortController().signal
      )
    ).rejects.toBeInstanceOf(YoutubeResolutionError);

    // Transient yt-dlp/proxy/timeout/abort/config faults propagate unchanged (never converted to YoutubeResolutionError)
    for (const reason of ["runtime", "process", "timeout", "cancelled"] as const) {
      readYoutubeMediaMetadataMock.mockRejectedValueOnce(new YoutubeMetadataError(reason));
      await expect(
        resolveYoutubeMedia(
          { videoId: VIDEO_ID, channelId: CHANNEL_ID },
          new AbortController().signal
        )
      ).rejects.toMatchObject({ name: "Error", reason });
    }
    readYoutubeMediaMetadataMock.mockRejectedValueOnce(
      new Error("Unsupported proxy configuration")
    );
    await expect(
      resolveYoutubeMedia(
        { videoId: VIDEO_ID, channelId: CHANNEL_ID },
        new AbortController().signal
      )
    ).rejects.toThrow("Unsupported proxy configuration");
  });

  it("rebinds cached YouTube selection onto current mappingRevision/playlist identity and rejects channelId mismatch fail-closed (O2.2)", () => {
    const staleRef = syntheticYoutubeSource();
    const staleRow = {
      urlHash: "stale-hash",
      sourceModule: "youtube" as const,
      audioLanguage: "de",
      subtitleLanguage: null,
      subtitleLanguagesJson: null,
      originalVersion: false,
      audioDescription: false,
      signLanguage: false,
      clearSpeech: false,
      width: 1280,
      height: 720,
      availableUntil: null,
      extraJson: JSON.stringify({
        sourceRef: staleRef,
        renditions: [staleRef],
        duration: 120,
      }),
      status: "ok" as const,
      enrichedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
    };
    const url = youtubeWatchUrl(staleRef);
    const freshIdentity = {
      version: 1 as const,
      family: "youtube" as const,
      videoId: staleRef.videoId,
      channelId: staleRef.channelId,
      playlistId: "PLnewplaylist999",
      mappingRevision: "b".repeat(64),
      programme: { kind: "series" as const, targetId: 42, season: 2, episode: 9 },
      originalTitle: "Synthetic series, Staffel 2, Folge 9: Updated title",
    };
    const freshItem: ApiResultItem = {
      channel: "YouTube",
      topic: "Synthetic series",
      title: freshIdentity.originalTitle,
      description: "",
      filmlisteTimestamp: 1_700_000_000,
      duration: 120,
      size: 0,
      url_website: url,
      url_video: "",
      url_video_low: "",
      url_video_hd: "",
      sourceProviderId: "youtube",
      sourceRef: freshIdentity,
    };

    const hydrated = applyStoredFacts(freshItem, staleRow, url);
    expect(hydrated.sourceRef).toEqual({ ...freshIdentity, selection: staleRef.selection });
    expect(hydrated.sourceRenditions).toEqual([
      { ...freshIdentity, selection: staleRef.selection },
    ]);
    expect(hydrated.sourceAudioEvidence).toMatchObject({
      provider: "youtube",
      videoId: staleRef.videoId,
      channelId: staleRef.channelId,
      language: "de",
    });

    // Mismatched channelId in stored row must return item completely untouched (0 leaked scalar facts).
    const foreignItem: ApiResultItem = {
      ...freshItem,
      sourceRef: { ...freshIdentity, channelId: "UCzzzzzzzzzzzzzzzzzzzzzz" },
    };
    const rejected = applyStoredFacts(foreignItem, staleRow, url);
    expect(rejected).toBe(foreignItem);
    expect(rejected.audioLanguage).toBeUndefined();
    expect(rejected.sourceAudioEvidence).toBeUndefined();
    expect(rejected.sourceRenditions).toBeUndefined();

    // Malformed legacy selection in extraJson must return item untouched instead of throwing ZodError.
    const corruptRow = {
      ...staleRow,
      extraJson: JSON.stringify({
        sourceRef: { ...staleRef, selection: { invalidField: true } },
      }),
    };
    expect(applyStoredFacts(freshItem, corruptRow, url)).toBe(freshItem);
  });
});

describe("YouTube R5.2 opt-in age-gate, unlisted, editorial TTML/SRT, dual-audio, and SponsorBlock", () => {
  it("blocks age_limit > 0 by default, allows it when opted in, and accepts unlisted bound videos while rejecting private ones", async () => {
    const basePayload = {
      id: VIDEO_ID,
      channel_id: CHANNEL_ID,
      duration: 1800,
      age_limit: 16,
      availability: "unlisted",
      formats: [
        {
          format_id: "140-de",
          url: cdnUrl("140-de"),
          protocol: "https",
          vcodec: "none",
          acodec: "mp4a.40.2",
          language: "de",
          audio_channels: 2,
          abr: 128,
        },
        {
          format_id: "140-en",
          url: cdnUrl("140-en"),
          protocol: "https",
          vcodec: "none",
          acodec: "mp4a.40.2",
          language: "en",
          audio_channels: 2,
          abr: 128,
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
        },
      ],
      subtitles: {
        de: [{ ext: "ttml", url: "https://timedtext.example.invalid/de.ttml", name: "Deutsch" }],
        en: [{ ext: "srt", url: "https://timedtext.example.invalid/en.srt", name: "English" }],
        fr: [{ ext: "json3", url: "https://timedtext.example.invalid/fr.json3", name: "JSON3" }],
      },
      automatic_captions: {
        es: [{ ext: "ttml", url: "https://timedtext.example.invalid/auto-es.ttml", name: "Auto" }],
      },
    };

    // Default allowAgeRestricted=false fails closed on age_limit: 16.
    readYoutubeMediaMetadataMock.mockResolvedValueOnce(basePayload);
    await expect(
      resolveYoutubeMedia(
        { videoId: VIDEO_ID, channelId: CHANNEL_ID },
        new AbortController().signal
      )
    ).rejects.toBeInstanceOf(YoutubeResolutionError);

    // Opt-in allowAgeRestricted=true accepts age_limit: 16 + unlisted + editorial TTML/SRT + dual-audio OV,
    // while strictly discarding json3 and automatic_captions.
    readYoutubeMediaMetadataMock.mockResolvedValueOnce(basePayload);
    const allowed = await resolveYoutubeMedia(
      { videoId: VIDEO_ID, channelId: CHANNEL_ID },
      new AbortController().signal,
      undefined,
      { allowAgeRestricted: true }
    );
    expect(allowed.selection.language).toBe("de");
    expect(allowed.secondaryAudio).toMatchObject({
      language: "en",
      formatId: "140-en",
      acodec: "aac",
    });
    expect(allowed.audioTracks).toEqual([
      { language: "de", kind: "standard", codec: "aac", channels: 2 },
      { language: "en", kind: "original", codec: "aac", channels: 2 },
    ]);
    expect(allowed.subtitleTracks).toEqual([
      {
        url: "https://timedtext.example.invalid/de.ttml",
        language: "de",
        format: "ttml",
        label: "Deutsch",
      },
      {
        url: "https://timedtext.example.invalid/en.srt",
        language: "en",
        format: "srt",
        label: "English",
      },
    ]);

    // Private videos still fail closed even with allowAgeRestricted=true.
    readYoutubeMediaMetadataMock.mockResolvedValueOnce({
      ...basePayload,
      age_limit: 0,
      availability: "private",
    });
    await expect(
      resolveYoutubeMedia(
        { videoId: VIDEO_ID, channelId: CHANNEL_ID },
        new AbortController().signal,
        undefined,
        { allowAgeRestricted: true }
      )
    ).rejects.toBeInstanceOf(YoutubeResolutionError);
  });

  it("keeps SponsorBlock strictly opt-in (0 requests when off) and supports chapters + safe remove keep-ranges", async () => {
    const { computeKeepRangesFromSponsorSegments, sponsorBlockSegmentsToChapters } =
      await import("./sponsorblock");
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    readYoutubeMediaMetadataMock.mockResolvedValueOnce({
      id: VIDEO_ID,
      channel_id: CHANNEL_ID,
      duration: 600,
      availability: "public",
      formats: [
        {
          format_id: "140-de",
          url: cdnUrl("140-de"),
          protocol: "https",
          vcodec: "none",
          acodec: "mp4a.40.2",
          language: "de",
          audio_channels: 2,
        },
        {
          format_id: "137",
          url: cdnUrl("137"),
          protocol: "https",
          vcodec: "avc1.640028",
          acodec: "none",
          width: 1920,
          height: 1080,
        },
      ],
    });

    const offResult = await resolveYoutubeMedia(
      { videoId: VIDEO_ID, channelId: CHANNEL_ID },
      new AbortController().signal,
      undefined,
      { includeSponsorBlock: true, sponsorBlockMode: "off" }
    );
    expect(offResult.sponsorBlockMode).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Chapter conversion formats human-readable chapter markers in milliseconds.
    const chapters = sponsorBlockSegmentsToChapters([
      { startSeconds: 30, endSeconds: 75, category: "sponsor" },
    ]);
    expect(chapters).toEqual([{ startMs: 30_000, endMs: 75_000, title: "[SponsorBlock] Sponsor" }]);

    // Keep-range calculation merges overlapping skip windows and guards against erasing >= 90%.
    expect(
      computeKeepRangesFromSponsorSegments(600, [
        { startSeconds: 30, endSeconds: 60, category: "sponsor" },
        { startSeconds: 59.9, endSeconds: 90, category: "selfpromo" },
        { startSeconds: 580, endSeconds: 600, category: "outro" },
      ])
    ).toEqual([
      { startSeconds: 0, endSeconds: 30 },
      { startSeconds: 90, endSeconds: 580 },
    ]);
    expect(
      computeKeepRangesFromSponsorSegments(100, [
        { startSeconds: 0, endSeconds: 95, category: "sponsor" },
      ])
    ).toEqual([]);
  });
});
