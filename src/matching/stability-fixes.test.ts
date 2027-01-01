import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolutionBucket, selectRenditions } from "@/lib/rendition-quality";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { selectLanguageVariants } from "@/lib/language-editions";
import { sanitizeProgressUpdate } from "@/server/download-manager";
import { downloadFile } from "@/transports/download-transfer";
import type { ApiResultItem } from "@/types";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("classifies widescreen, 4:3 HD and intermediate dimensions into standard resolution buckets", () => {
  expect(resolutionBucket(1920, 800)).toBe("1080p");
  expect(resolutionBucket(1280, 536)).toBe("720p");
  expect(resolutionBucket(960, 540)).toBe("576p");
  expect(resolutionBucket(1440, 1080)).toBe("1080p");
  expect(resolutionBucket(3840, 1600)).toBe("2160p");
  expect(resolutionBucket(640, 360)).toBe("480p");
  expect(resolutionBucket(320, 240)).toBe("UNKNOWN");

  const item: ApiResultItem = {
    channel: "ARTE.DE",
    topic: "Film",
    title: "Cinemascope Test",
    description: "",
    filmlisteTimestamp: 1,
    duration: 5400,
    size: 100,
    url_website: "https://example.invalid/video",
    url_video_hd: "https://cdn.example.invalid/cinemascope.mp4",
    url_video: "https://cdn.example.invalid/standard.mp4",
    url_video_low: "",
    sourceVideoDimensions: [
      { url: "https://cdn.example.invalid/cinemascope.mp4", width: 1920, height: 800 },
      { url: "https://cdn.example.invalid/standard.mp4", width: 1280, height: 720 },
    ],
  };

  const best = selectRenditions(item, "best");
  expect(best).toHaveLength(1);
  expect(best[0].quality).toBe("1080p");
  expect(best[0].url).toBe("https://cdn.example.invalid/cinemascope.mp4");
});

it("excludes audio description and sign language in the fresh default language policy", () => {
  expect(DEFAULT_LANGUAGE_POLICY.includeAudioDescription).toBe(false);
  expect(DEFAULT_LANGUAGE_POLICY.includeSignLanguage).toBe(false);

  const base: ApiResultItem = {
    channel: "ARD",
    topic: "Serie",
    title: "Episode 1",
    description: "",
    filmlisteTimestamp: 1,
    duration: 2700,
    size: 100,
    url_website: "https://example.invalid/ep1",
    url_video: "https://cdn.example.invalid/ep1.mp4",
    url_video_hd: "",
    url_video_low: "",
    audioLanguage: "de",
  };
  const ad: ApiResultItem = {
    ...base,
    title: "Episode 1 (Audiodeskription)",
    url_video: "https://cdn.example.invalid/ep1-ad.mp4",
    audioDescription: true,
  };
  const sign: ApiResultItem = {
    ...base,
    title: "Episode 1 (Gebärdensprache)",
    url_video: "https://cdn.example.invalid/ep1-dgs.mp4",
    signLanguage: true,
  };

  expect(selectLanguageVariants([ad, sign], DEFAULT_LANGUAGE_POLICY)).toEqual([]);
  expect(selectLanguageVariants([base, ad, sign], DEFAULT_LANGUAGE_POLICY)).toEqual([base]);
});

it("clamps and rounds progress updates to integer/BigInt values and lets MP4 transfer survive onProgress DB errors", async () => {
  expect(sanitizeProgressUpdate(38.42, 1234.6, 5000.4, 999.9)).toEqual({
    progress: 38,
    downloadedBytes: BigInt(1235),
    totalSize: BigInt(5000),
    speed: BigInt(1000),
  });
  expect(sanitizeProgressUpdate(150, -10, Number.NaN, Number.POSITIVE_INFINITY)).toEqual({
    progress: 100,
    downloadedBytes: BigInt(0),
    totalSize: BigInt(0),
    speed: BigInt(0),
  });

  const payload = Buffer.from("synthetic-mp4-stream-payload");
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(payload, {
          status: 200,
          headers: { "content-length": String(payload.length) },
        })
    )
  );
  const dir = await mkdtemp(path.join(tmpdir(), "pingufunk-progress-"));
  const dest = path.join(dir, "video.mp4");
  try {
    let calls = 0;
    const failure = await downloadFile(
      "https://cdn.example.invalid/video.mp4",
      dest,
      async () => {
        calls++;
        throw new Error("Simulated transient DB failure");
      },
      undefined,
      { lookupHost: async () => [{ address: "93.184.216.34", family: 4 }] }
    );
    expect(failure).toBeNull();
    expect(calls).toBeGreaterThan(0);
    expect(await readFile(dest)).toEqual(payload);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("orders selectLanguageVariants by contentDates.broadcastAt before filmlisteTimestamp and matches late-night Berlin broadcasts in episode availability", async () => {
  const { computeSeriesEpisodeAvailability } = await import("@/orchestration/episode-availability");

  const olderBroadcastReindexed: ApiResultItem = {
    channel: "ARD",
    topic: "Tagesthemen",
    title: "Sendung A",
    description: "",
    filmlisteTimestamp: 1_760_500_000, // newer catalogue touch
    contentDates: { broadcastAt: 1_760_100_000, catalogueUpdatedAt: 1_760_500_000 },
    duration: 1800,
    size: 100,
    url_website: "https://example.invalid/a",
    url_video: "https://cdn.example.invalid/a.mp4",
    url_video_hd: "",
    url_video_low: "",
    audioLanguage: "de",
  };
  const newerBroadcast: ApiResultItem = {
    ...olderBroadcastReindexed,
    title: "Sendung B",
    filmlisteTimestamp: 1_760_300_000, // older catalogue touch
    contentDates: { broadcastAt: 1_760_250_000, catalogueUpdatedAt: 1_760_300_000 },
    url_video: "https://cdn.example.invalid/b.mp4",
  };
  const ordered = selectLanguageVariants(
    [olderBroadcastReindexed, newerBroadcast],
    DEFAULT_LANGUAGE_POLICY
  );
  expect(ordered.map((entry) => entry.title)).toEqual(["Sendung B", "Sendung A"]);

  // 2026-07-09T22:15:00Z is 2026-07-10 00:15 Europe/Berlin (CEST).
  const lateNightEpoch = Math.floor(Date.parse("2026-07-09T22:15:00Z") / 1000);
  const avail = computeSeriesEpisodeAvailability(
    55555,
    [
      {
        seasonNumber: 2026,
        episodeNumber: 1,
        title: "Nachtausgabe",
        airDate: "2026-07-10",
        runtimeMinutes: 30,
      },
    ],
    [
      {
        channel: "ZDF",
        topic: "Nachtmagazin",
        title: "Nachtmagazin spezial",
        description: "",
        filmlisteTimestamp: lateNightEpoch,
        contentDates: { broadcastAt: lateNightEpoch, catalogueUpdatedAt: lateNightEpoch },
        duration: 1800,
        size: 100,
        url_website: "https://example.invalid/n",
        url_video: "https://cdn.example.invalid/n.mp4",
        url_video_hd: "",
        url_video_low: "",
        audioLanguage: "de",
      },
    ],
    () => ({
      status: "available",
      badges: [
        {
          source: "ZDF",
          sourceModule: "zdf",
          resolution: "1080p",
          audioLanguage: "de",
          adOrOvOnly: false,
          availableUntil: null,
          label: "ZDF",
          url: "https://cdn.example.invalid/n.mp4",
        },
      ],
      earliestAvailableUntil: null,
    }),
    {
      title: "Nachtmagazin",
      aliases: [],
      ruleTopics: [],
      minDurationSeconds: 300,
      tolerancePercent: 25,
    }
  );
  expect(avail[0]?.status).toBe("available");
});
