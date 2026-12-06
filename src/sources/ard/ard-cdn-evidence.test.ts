import { afterEach, expect, it, vi } from "vitest";
import type { ApiResultItem } from "@/types";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { isProbeableMp4 } from "@/lib/mp4-audio-language";
import { ardSource, isArdHlsUrl, isArdProgressiveMp4 } from "@/sources/ard";
import {
  enrichSourceAudio,
  mediaSourceIdentity,
  resolveSourceStream,
  verifySourceAudio,
} from "@/sources/registry";
import { generateMovieRssItems } from "@/protocol/newznab";
import { decodeReleaseFromSearchParams, generateFakeNzb } from "@/protocol/nzb-release";
import { parseNzbContent } from "@/downloads/download";

const id = Buffer.from("crid://example.invalid/synthetic/cdn-film").toString("base64url");
const urls = ["1080", "720", "360"].map(
  (height) => `https://rbb-progressive.ard-mcdn.de/synthetic/film-${height}.mp4?edition=standard`
);
const item: ApiResultItem = {
  channel: "RBB",
  topic: "Synthetic Film",
  title: "Synthetic Film",
  description: "",
  duration: 600,
  size: 123456,
  filmlisteTimestamp: 1700000000,
  url_website: `https://www.ardmediathek.de/video/${id}`,
  url_video_hd: urls[0],
  url_video: urls[1],
  url_video_low: urls[2],
};
const dimensions = [
  [1920, 1080],
  [1280, 720],
  [640, 360],
];
function page() {
  return {
    widgets: [
      {
        id,
        type: "player_ondemand",
        blockedByLoginOnly: false,
        blockedByFsk: false,
        geoblocked: false,
        availableTo: "2099-01-01T00:00:00Z",
        mediaCollection: {
          embedded: {
            meta: { ovLanguageCode: "eng" },
            streams: [
              {
                kind: "main",
                media: urls.map((url, index) => ({
                  url,
                  mimeType: "video/mp4",
                  audios: [{ kind: "standard", languageCode: "deu" }],
                  maxHResolutionPx: dimensions[index][0],
                  maxVResolutionPx: dimensions[index][1],
                })),
              },
            ],
          },
        },
      },
    ],
  };
}
function mock(value = page()) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(value));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
afterEach(() => vi.unstubAllGlobals());

it("revalidates a stored RBB expectation independently of the current producer", async () => {
  const fetch = mock();
  const evidence = {
    provider: "ard_media" as const,
    videoId: id,
    language: "de",
    mediaIdentity: mediaSourceIdentity(urls[0]),
  };
  await expect(verifySourceAudio(evidence, urls[0], new HttpRequestBudget())).resolves.toEqual(
    evidence
  );
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `https://api.ardmediathek.de/page-gateway/pages/ard/item/${id}?embedded=true`,
    expect.objectContaining({ redirect: "error" })
  );
});

it("binds RBB German audio and dimensions per rendition through film RSS/NZB and fresh worker lookup", async () => {
  const fetch = mock();
  const enriched = (await enrichSourceAudio([item], new HttpRequestBudget())).get(item)!;
  expect(enriched).toHaveLength(3);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `https://api.ardmediathek.de/page-gateway/pages/ard/item/${id}?embedded=true`,
    expect.objectContaining({ redirect: "error" })
  );
  for (const [index, rendition] of enriched.entries()) {
    expect(rendition).toMatchObject({ audioLanguage: "de", originalVersion: false });
    const [rss] = generateMovieRssItems(
      { item: rendition, score: 100, titleMatch: "exact", durationDiff: 0 },
      {
        tmdbId: 2147483001,
        imdbId: null,
        title: "Synthetic Film",
        germanTitle: "Synthetic Film",
        runtime: 10,
        releaseDate: "2024-01-01",
      },
      "best",
      false
    );
    expect(rss.title).toContain(".2024.GERMAN.");
    expect(rss.title).toContain(index === 2 ? ".480p.WEB." : `.${dimensions[index][1]}p.WEB.`);
    expect(rss.link).toBe(urls[index]);
    const query = new URL(rss.enclosure.url, "http://localhost").searchParams;
    const decodedRelease = decodeReleaseFromSearchParams(query);
    expect(decodedRelease.ok).toBe(true);
    const expected = decodedRelease.ok ? decodedRelease.release.mediaExpectations : undefined;
    expect(expected).toEqual({
      schema: "job_spec_v1",
      transport: "mp4",
      audioLanguage: "de",
    });
    expect(
      parseNzbContent(
        generateFakeNzb({ title: rss.title, url: urls[index], mediaExpectations: expected })
      )
    ).toEqual({ title: rss.title, url: urls[index], mediaExpectations: expected });
    await expect(
      verifySourceAudio(
        {
          provider: "ard_media",
          videoId: id,
          language: "de",
          mediaIdentity: mediaSourceIdentity(urls[index]),
        },
        urls[index],
        new HttpRequestBudget()
      )
    ).resolves.toMatchObject({ provider: "ard_media", videoId: id, language: "de" });
  }
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(item).not.toHaveProperty("audioLanguage");
  expect(isProbeableMp4(urls[0])).toBe(false);
});

it.each([
  ["http://rbb-progressive.ard-mcdn.de/film.mp4", 0, false],
  ["https://rbb-progressive.ard-mcdn.de.evil.invalid/film.mp4", 2, true],
  ["https://other.ard-mcdn.de/film.mp4", 2, true],
  ["https://rbb-progressive.ard-mcdn.de:8443/film.mp4", 0, false],
  ["https://private:secret@rbb-progressive.ard-mcdn.de/film.mp4", 0, false],
  ["https://rbb-progressive.ard-mcdn.de/film.m3u8", 2, false],
  [`${urls[0]}#other`, 0, false],
  ["not-a-url", 0, false],
])(
  "does not grant evidence to an undeclared or invalid ARD asset %s",
  async (url, requests, progressive) => {
    const fetch = mock();
    expect(isArdProgressiveMp4(url)).toBe(progressive);
    expect(isArdHlsUrl(url)).toBe(url.endsWith(".m3u8"));
    const candidate = { ...item, url_video: url, url_video_hd: "", url_video_low: "" };
    const enriched = (await enrichSourceAudio([candidate], new HttpRequestBudget())).get(
      candidate
    )!;
    expect(
      enriched.every(
        (item) =>
          !item.audioLanguage && !item.sourceAudioEvidence && !item.sourceVideoDimensions?.length
      )
    ).toBe(true);
    await expect(
      verifySourceAudio(
        {
          provider: "ard_media",
          videoId: id,
          language: "de",
          mediaIdentity: mediaSourceIdentity(url),
        },
        url,
        new HttpRequestBudget()
      )
    ).rejects.toThrow("Source evidence mismatch");
    expect(fetch).toHaveBeenCalledTimes(requests);
    for (const [target] of fetch.mock.calls)
      expect(target).toBe(
        `https://api.ardmediathek.de/page-gateway/pages/ard/item/${id}?embedded=true`
      );
  }
);

it.each([
  "selector",
  "foreign-id",
  "french",
  "mixed",
  "unknown",
  "auxiliary",
  "expired",
  "blocked",
])("rejects changed RBB worker evidence: %s", async (kind) => {
  const value = page();
  const player = value.widgets[0],
    stream = player.mediaCollection.embedded.streams[0];
  if (kind === "selector") stream.media[0].url += "&audio=other";
  if (kind === "foreign-id")
    player.id = Buffer.from("crid://example.invalid/other").toString("base64url");
  if (kind === "french") stream.media[0].audios[0].languageCode = "fra";
  if (kind === "mixed") stream.media[0].audios.push({ kind: "standard", languageCode: "fra" });
  if (kind === "unknown") stream.media[0].audios[0].languageCode = "und";
  if (kind === "auxiliary") stream.kind = "sign-language";
  if (kind === "expired") player.availableTo = "2000-01-01T00:00:00Z";
  if (kind === "blocked") player.blockedByLoginOnly = true;
  const fetch = mock(value);
  await expect(
    verifySourceAudio(
      {
        provider: "ard_media",
        videoId: id,
        language: "de",
        mediaIdentity: mediaSourceIdentity(urls[0]),
      },
      urls[0],
      new HttpRequestBudget()
    )
  ).rejects.toThrow("Source evidence mismatch");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("cannot transfer RBB evidence across selectors or invent it from an RBB sender label", async () => {
  const fetch = mock();
  const candidate = { ...item, url_website: "https://example.invalid/film" };
  expect((await enrichSourceAudio([candidate], new HttpRequestBudget())).get(candidate)).toEqual([
    candidate,
  ]);
  await expect(
    verifySourceAudio(
      {
        provider: "ard_media",
        videoId: id,
        language: "de",
        mediaIdentity: mediaSourceIdentity(urls[0]),
      },
      `${urls[0]}&audio=other`,
      new HttpRequestBudget()
    )
  ).rejects.toThrow("Source evidence mismatch");
  expect(fetch).not.toHaveBeenCalled();
});

it("extracts structured Page-Gateway subtitles and enriches/verifies/resolves pure ARD HLS items", async () => {
  const hlsUrl = "https://rbb-hls.ard-mcdn.de/synthetic/film-master.m3u8";
  const vttUrl = "https://api.ardmediathek.de/subtitle/synthetic/deu-hoh.vtt";
  const ebuttUrl = "https://api.ardmediathek.de/subtitle/synthetic/deu-hoh.xml";
  const engSubUrl = "https://api.ardmediathek.de/subtitle/synthetic/eng.ttml";
  const hlsMaster = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch",DEFAULT=YES,URI="https://rbb-hls.ard-mcdn.de/synthetic/audio-de.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="Originalton",URI="https://rbb-hls.ard-mcdn.de/synthetic/audio-en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=6200000,AVERAGE-BANDWIDTH=5400000,RESOLUTION=1920x1080,AUDIO="aud"
https://rbb-hls.ard-mcdn.de/synthetic/video-1080.m3u8
`;
  const hlsPage = {
    widgets: [
      {
        id,
        type: "player_ondemand",
        blockedByLoginOnly: false,
        blockedByFsk: false,
        geoblocked: false,
        availableTo: "2099-06-01T00:00:00Z",
        mediaCollection: {
          embedded: {
            meta: { ovLanguageCode: "eng" },
            subtitles: [
              {
                kind: "hoh",
                languageCode: "deu",
                sources: [
                  { kind: "ebutt", url: ebuttUrl },
                  { kind: "webvtt", url: vttUrl },
                ],
              },
              {
                kind: "normal",
                languageCode: "eng",
                sources: [{ kind: "ebutt", url: engSubUrl }],
              },
            ],
            streams: [
              {
                kind: "main",
                media: [
                  {
                    url: hlsUrl,
                    mimeType: "application/vnd.apple.mpegurl",
                    audios: [{ kind: "standard", languageCode: "deu" }],
                  },
                ],
              },
            ],
          },
        },
      },
    ],
  };

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input) => {
      const target = String(input);
      if (target.includes("/page-gateway/")) return Response.json(hlsPage);
      if (target === hlsUrl) return new Response(hlsMaster, { status: 200 });
      return new Response("not found", { status: 404 });
    })
  );

  const hlsItem: ApiResultItem = {
    ...item,
    url_video_hd: hlsUrl,
    url_video: "",
    url_video_low: "",
    url_subtitle: vttUrl, // duplicate of Page-Gateway VTT must be deduplicated
  };

  const facts = await ardSource.enrich(hlsItem, { budget: new HttpRequestBudget(6, 5_000) });
  expect(facts).toMatchObject({
    sourceModule: "ard",
    audioLanguage: "de",
    width: 1920,
    height: 1080,
    subtitleLanguage: "de",
    subtitleLanguages: ["de", "en"],
    subtitleTracks: [
      { url: vttUrl, language: "deu", format: "vtt", hearingImpaired: true },
      { url: engSubUrl, language: "eng", format: "ttml" },
    ],
  });
  expect(facts?.availableUntil?.toISOString()).toBe("2099-06-01T00:00:00.000Z");

  const enriched = (await enrichSourceAudio([hlsItem], new HttpRequestBudget(6, 5_000))).get(
    hlsItem
  )!;
  expect(enriched).toHaveLength(1);
  expect(enriched[0]).toMatchObject({
    audioLanguage: "de",
    bandwidthBps: 5_400_000,
    sourceVideoDimensions: [{ url: hlsUrl, width: 1920, height: 1080 }],
    subtitleLanguage: "de",
    subtitleLanguages: ["de", "en"],
    sourceSubtitleTracks: [
      { url: vttUrl, language: "deu", format: "vtt", hearingImpaired: true },
      { url: engSubUrl, language: "eng", format: "ttml" },
    ],
  });

  const evidence = enriched[0].sourceAudioEvidence!;
  expect(evidence).toMatchObject({ provider: "ard_media", videoId: id, language: "de" });
  await expect(verifySourceAudio(evidence, hlsUrl, new HttpRequestBudget())).resolves.toEqual(
    evidence
  );

  const resolved = await resolveSourceStream(hlsUrl, { budget: new HttpRequestBudget() });
  expect(resolved).toMatchObject({
    videoUrl: "https://rbb-hls.ard-mcdn.de/synthetic/video-1080.m3u8",
    audioUrl: "https://rbb-hls.ard-mcdn.de/synthetic/audio-de.m3u8",
    language: "de",
    width: 1920,
    height: 1080,
    secondaryAudio: {
      url: "https://rbb-hls.ard-mcdn.de/synthetic/audio-en.m3u8",
      language: "eng",
      title: "Originalton",
    },
  });
});

it("selects deterministically the smallest standard ARD OV-MP4 track and excludes AD, speech-optimized, DGS, and DE productions (F4.4)", async () => {
  const id = Buffer.from("crid://ard.de/f44-ov-audio-test").toString("base64url");
  const website = `https://www.ardmediathek.de/video/${id}`;
  const mainDe1080 = "https://cdn.ard-synthetic.invalid/film-de-1080p.mp4";
  const ovFr1080 = "https://cdn.ard-synthetic.invalid/film-fr-1080p.mp4";
  const ovFr720 = "https://cdn.ard-synthetic.invalid/film-fr-720p.mp4";
  const ovFr360 = "https://cdn.ard-synthetic.invalid/film-fr-360p.mp4";
  const ovFrAd240 = "https://cdn.ard-synthetic.invalid/film-fr-ad-240p.mp4";
  const ovFrKs240 = "https://cdn.ard-synthetic.invalid/film-fr-ks-240p.mp4";
  const ovFrDgs240 = "https://cdn.ard-synthetic.invalid/film-fr-dgs-240p.mp4";

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        widgets: [
          {
            id,
            type: "player_ondemand",
            availableTo: "2099-06-01T00:00:00Z",
            mediaCollection: {
              embedded: {
                meta: { ovLanguageCode: "fr" },
                subtitles: [],
                streams: [
                  {
                    kind: "main",
                    media: [
                      {
                        url: mainDe1080,
                        mimeType: "video/mp4",
                        maxHResolutionPx: 1920,
                        maxVResolutionPx: 1080,
                        audios: [{ languageCode: "de", kind: "standard" }],
                      },
                      {
                        url: ovFr1080,
                        mimeType: "video/mp4",
                        maxHResolutionPx: 1920,
                        maxVResolutionPx: 1080,
                        audios: [{ languageCode: "fr", kind: "standard" }],
                      },
                      {
                        url: ovFr720,
                        mimeType: "video/mp4",
                        maxHResolutionPx: 1280,
                        maxVResolutionPx: 720,
                        audios: [{ languageCode: "fr", kind: "standard" }],
                      },
                      {
                        url: ovFr360,
                        mimeType: "video/mp4",
                        maxHResolutionPx: 640,
                        maxVResolutionPx: 360,
                        audios: [{ languageCode: "fr", kind: "standard" }],
                      },
                      // Smaller AD, speech-optimized and DGS tracks must NEVER be selected
                      {
                        url: ovFrAd240,
                        mimeType: "video/mp4",
                        maxHResolutionPx: 426,
                        maxVResolutionPx: 240,
                        audios: [{ languageCode: "fr", kind: "audio-description" }],
                      },
                      {
                        url: ovFrKs240,
                        mimeType: "video/mp4",
                        maxHResolutionPx: 426,
                        maxVResolutionPx: 240,
                        audios: [{ languageCode: "fr", kind: "speech-optimized" }],
                      },
                      {
                        url: ovFrDgs240,
                        mimeType: "video/mp4",
                        maxHResolutionPx: 426,
                        maxVResolutionPx: 240,
                        audios: [{ languageCode: "fr", kind: "standard" }],
                      },
                    ],
                  },
                ],
              },
            },
          },
        ],
      })
    )
  );

  const item: ApiResultItem = {
    channel: "ARD",
    topic: "Spielfilm",
    title: "Französischer Klassiker",
    description: "Synthetic ARD OV dual-audio test",
    filmlisteTimestamp: 1_700_000_000,
    duration: 5400,
    size: 1_200_000_000,
    url_website: website,
    url_video_hd: mainDe1080,
    url_video: "",
    url_video_low: "",
  };

  const facts = await ardSource.enrich(item, { budget: new HttpRequestBudget(6, 5_000) });
  expect(facts).not.toBeNull();
  expect(facts!.audioLanguage).toBe("de");
  expect(facts!.audioTracks).toEqual([
    {
      language: "fr",
      kind: "original",
      url: ovFr360,
      label: "Originalton (Französisch)",
    },
  ]);
  expect(JSON.parse(facts!.extraJson ?? "{}").audioTracks).toEqual(facts!.audioTracks);

  // enrichRenditions attaches the same smallest OV-MP4 track to German standard slot only
  const expanded = await ardSource.enrichRenditions!(
    { ...item, url_video: ovFr720 },
    { budget: new HttpRequestBudget(6, 5_000) }
  );
  expect(expanded).toHaveLength(2);
  expect(expanded![0].audioLanguage).toBe("de");
  expect(expanded![0].sourceAudioTracks).toEqual(facts!.audioTracks);
  expect(expanded![1].audioLanguage).toBe("fr");
  expect(expanded![1].sourceAudioTracks).toBeUndefined();
});

it("handles #rundfunkarr-height fragments cleanly in ardSource.resolveStream while rejecting arbitrary hashes", async () => {
  const masterUrl = "https://mcdn.daserste.de/daserste/de/master.m3u8";
  const manifest = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Deutsch",LANGUAGE="de",DEFAULT=YES,URI="https://mcdn.daserste.de/daserste/de/audio-de.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="aud"
https://mcdn.daserste.de/daserste/de/v1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,AUDIO="aud"
https://mcdn.daserste.de/daserste/de/v720.m3u8
`;
  const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
    expect(String(input)).toBe(masterUrl);
    return new Response(manifest, { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const resolved = await ardSource.resolveStream!(`${masterUrl}#rundfunkarr-height=720`, {
    budget: new HttpRequestBudget(4, 5_000),
  });
  expect(resolved).toMatchObject({
    videoUrl: "https://mcdn.daserste.de/daserste/de/v720.m3u8",
    audioUrl: "https://mcdn.daserste.de/daserste/de/audio-de.m3u8",
    height: 720,
  });

  expect(
    await ardSource.resolveStream!(`${masterUrl}#arbitrary`, {
      budget: new HttpRequestBudget(4, 5_000),
    })
  ).toBeNull();

  // Private/loopback HLS URLs must be rejected before any network fetch.
  fetchMock.mockClear();
  expect(
    await ardSource.resolveStream!("https://127.0.0.1/daserste/de/master.m3u8", {
      budget: new HttpRequestBudget(4, 5_000),
    })
  ).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();

  // OV-only ARD HLS manifest preserves its real language ("fr") rather than omitting or stamping "de".
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Originalton",LANGUAGE="fr",DEFAULT=YES,URI="https://mcdn.daserste.de/daserste/fr/audio-fr.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,AUDIO="aud"
https://mcdn.daserste.de/daserste/fr/v720.m3u8
`,
          { status: 200 }
        )
    )
  );
  const ovResolved = await ardSource.resolveStream!(masterUrl, {
    budget: new HttpRequestBudget(4, 5_000),
  });
  expect(ovResolved).toMatchObject({
    language: "fr",
    originalVersion: true,
    audioUrl: "https://mcdn.daserste.de/daserste/fr/audio-fr.m3u8",
  });
});
