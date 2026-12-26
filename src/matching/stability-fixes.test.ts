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

  const best = selectRenditions(item, "best", false);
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
