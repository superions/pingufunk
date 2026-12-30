import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";

vi.mock("@/lib/db", () => ({
  prisma: {
    sourceEnrichment: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      upsert: vi.fn(async () => ({})),
    },
  },
}));
import type { ApiResultItem } from "@/types";
import { sourceAvailabilityState } from "@/lib/content-dates";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { selectLanguageVariants } from "@/lib/language-editions";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { isProbeableMp4 } from "@/lib/mp4-audio-language";
import { eligibleRenditionItem } from "@/lib/rendition-quality";
import {
  ardEdition,
  ardSource,
  ardVideoId,
  isArdHlsUrl,
  isArdProgressiveMp4,
  matchArdMediaEntries,
} from "@/sources/ard";
import { ardDimensions } from "./media";
import { mp4RangeResponse, syntheticMp4 } from "../../../tests/fixtures/mp4";
import { enrichSourceAudio, mediaSourceIdentity, resolveSourceStream } from "@/sources/registry";
import { generateMatchedMovieRssItems, generateMovieRssItems } from "@/protocol/newznab";
import { withReleaseSigningKey } from "@/lib/indexer-url";
import {
  decodeReleaseFromSearchParams,
  generateFakeNzb,
  parseNzbContent,
} from "@/protocol/nzb-release";

const id = Buffer.from("crid://example.invalid/synthetic/cdn-film").toString("base64url");
beforeEach(() => {
  setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
});
afterEach(() => {
  setHostLookupImplementationForTests(null);
});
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

it("derives RBB Page-Gateway audio evidence independently from current rendition metadata", async () => {
  const fetch = mock();
  const facts = await ardSource.enrich(
    { ...item, url_video_hd: urls[0], url_video: "", url_video_low: "" },
    { budget: new HttpRequestBudget() }
  );
  expect(facts?.sourceAudioEvidence).toEqual({
    provider: "ard_media",
    videoId: id,
    language: "de",
    mediaIdentity: mediaSourceIdentity(urls[0]),
  });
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
      "best"
    );
    expect(rss.title).toContain(".2024.GERMAN.");
    expect(rss.title).toContain(index === 2 ? ".480p.WEB." : `.${dimensions[index][1]}p.WEB.`);
    expect(rss.link).toBe(urls[index]);
    const testSigningKey = Buffer.alloc(32, 0x61);
    const query = withReleaseSigningKey(
      testSigningKey,
      () => new URL(rss.enclosure.url, "http://localhost").searchParams
    );
    const decodedRelease = decodeReleaseFromSearchParams(query, testSigningKey);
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
    expect(rendition.sourceAudioEvidence).toEqual({
      provider: "ard_media",
      videoId: id,
      language: "de",
      mediaIdentity: mediaSourceIdentity(urls[index]),
    });
  }
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(item).not.toHaveProperty("audioLanguage");
  expect(isProbeableMp4(urls[0])).toBe(true);
  expect(isProbeableMp4("https://rbb-progressive.ard-mcdn.de.evil.invalid/film.mp4")).toBe(false);
  expect(isProbeableMp4("https://unknown-cdn.example.invalid/film.mp4")).toBe(false);
});

it.each([
  ["http://rbb-progressive.ard-mcdn.de/film.mp4", 0, false],
  ["https://rbb-progressive.ard-mcdn.de.evil.invalid/film.mp4", 1, true],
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
    expect(fetch).toHaveBeenCalledTimes(requests);
    const gatewayUrl = `https://api.ardmediathek.de/page-gateway/pages/ard/item/${id}?embedded=true`;
    if (requests >= 1) {
      expect(fetch.mock.calls[0][0]).toBe(gatewayUrl);
    }
    for (const [target] of fetch.mock.calls.slice(1)) {
      // Secondary fallback probes may only hit allowlisted public-broadcaster media URLs, never evil hosts.
      expect(target).toBe(url);
      expect(String(target)).not.toContain(".evil.invalid");
    }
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
])("rejects changed RBB Page-Gateway evidence: %s", async (kind) => {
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
  const candidate = { ...item, url_video_hd: urls[0], url_video: "", url_video_low: "" };
  const facts = await ardSource.enrich(candidate, { budget: new HttpRequestBudget() });
  if (kind === "expired") {
    expect(sourceAvailabilityState(facts?.sourceAvailability, urls[0])).toBe("expired");
    const expanded = await ardSource.enrichRenditions!(candidate, {
      budget: new HttpRequestBudget(),
    });
    expect(expanded).toHaveLength(1);
    expect(eligibleRenditionItem(expanded![0]).url_video_hd).toBe("");
  } else if (kind === "blocked") {
    expect(facts?.sourceAudioEvidence).toBeUndefined();
    expect(facts?.status).toBe("unavailable");
  } else if (kind === "french") {
    expect(facts?.sourceAudioEvidence).toBeUndefined();
    expect(facts?.audioLanguage).toBe("fr");
  } else {
    expect(facts?.sourceAudioEvidence).toBeUndefined();
    expect(facts?.audioLanguage ?? null).toBeNull();
  }
  // "expired" queries Page-Gateway twice (enrich + enrichRenditions); "unknown" ("und") runs
  // bounded MP4 header fallback on allowlisted rbb-progressive.ard-mcdn.de (1 gateway + 1 range probe).
  expect(fetch).toHaveBeenCalledTimes(kind === "expired" || kind === "unknown" ? 2 : 1);
});

it("cannot transfer RBB evidence across selectors or invent it from an RBB sender label", async () => {
  const fetch = mock();
  const candidate = {
    ...item,
    url_website: "https://example.invalid/film",
    url_video_hd: "https://unprobeable.example.invalid/film-1080.mp4",
    url_video: "https://unprobeable.example.invalid/film-720.mp4",
    url_video_low: "",
  };
  expect((await enrichSourceAudio([candidate], new HttpRequestBudget())).get(candidate)).toEqual([
    candidate,
  ]);
  expect(fetch).not.toHaveBeenCalled();

  // Even with probeable regional ARD CDN URLs, ARD Page-Gateway is never queried from an RBB channel label alone.
  const regionalCandidate = { ...item, url_website: "https://example.invalid/film" };
  expect(
    (await enrichSourceAudio([regionalCandidate], new HttpRequestBudget())).get(regionalCandidate)
  ).toEqual([regionalCandidate]);
  expect(fetch.mock.calls.some(([target]) => String(target).includes("api.ardmediathek.de"))).toBe(
    false
  );
  expect(
    ardEdition(
      [
        {
          url: urls[0],
          mimeType: "video/mp4",
          audios: [{ kind: "standard", languageCode: "deu" }],
          maxHResolutionPx: 1920,
          maxVResolutionPx: 1080,
          originalLanguage: "eng",
        },
      ],
      `${urls[0]}&audio=other`
    )
  ).toBeNull();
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
  expect(evidence).toEqual({
    provider: "ard_media",
    videoId: id,
    language: "de",
    mediaIdentity: mediaSourceIdentity(hlsUrl),
  });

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
      language: "fra",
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

it("matches rotated ARD query tokens via stableUrlIdentity while rejecting unknown selectors and conflicting entries (O2.3)", async () => {
  const gatewayUrl =
    "https://rbb-progressive.ard-mcdn.de/synthetic/film-1080.mp4?edition=standard&token=gateway-fresh";
  const rotatedUrl =
    "https://rbb-progressive.ard-mcdn.de/synthetic/film-1080.mp4?edition=standard&token=filmliste-stale";
  const otherSelectorUrl =
    "https://rbb-progressive.ard-mcdn.de/synthetic/film-1080.mp4?edition=standard&audio=other&token=filmliste-stale";

  const tokenPage = page();
  tokenPage.widgets[0].mediaCollection.embedded.streams[0].media = [
    {
      url: gatewayUrl,
      mimeType: "video/mp4",
      audios: [{ kind: "standard", languageCode: "deu" }],
      maxHResolutionPx: 1920,
      maxVResolutionPx: 1080,
    },
  ];
  const media = tokenPage.widgets[0].mediaCollection.embedded.streams[0].media.map((entry) => ({
    ...entry,
    originalLanguage: "en" as string | null,
  }));

  expect(matchArdMediaEntries(media, rotatedUrl)).toHaveLength(1);
  expect(ardEdition(media, rotatedUrl)).toEqual({
    audioLanguage: "de",
    originalVersion: false,
    audioDescription: false,
    clearSpeech: false,
  });
  expect(ardDimensions(media, rotatedUrl)).toEqual({ width: 1920, height: 1080 });

  // Unrecognized selectors (&audio=other), unsafe fragments (#other), credentials, non-HTTPS,
  // and private/loopback hosts stay strictly rejected.
  expect(matchArdMediaEntries(media, otherSelectorUrl)).toEqual([]);
  expect(matchArdMediaEntries(media, `${rotatedUrl}#other`)).toEqual([]);
  expect(
    matchArdMediaEntries(
      media,
      "https://user:pass@rbb-progressive.ard-mcdn.de/synthetic/film-1080.mp4?edition=standard&token=filmliste-stale"
    )
  ).toEqual([]);
  expect(
    matchArdMediaEntries(
      media,
      "http://rbb-progressive.ard-mcdn.de/synthetic/film-1080.mp4?edition=standard&token=filmliste-stale"
    )
  ).toEqual([]);
  expect(
    matchArdMediaEntries(
      [
        {
          url: "https://127.0.0.1/synthetic/film-1080.mp4?edition=standard&token=gateway-fresh",
          mimeType: "video/mp4",
          audios: [{ kind: "standard", languageCode: "deu" }],
          maxHResolutionPx: 1920,
          maxVResolutionPx: 1080,
          originalLanguage: "en",
        },
      ],
      "https://127.0.0.1/synthetic/film-1080.mp4?edition=standard&token=filmliste-stale"
    )
  ).toEqual([]);
  expect(ardEdition(media, otherSelectorUrl)).toBeNull();
  expect(ardDimensions(media, otherSelectorUrl)).toBeNull();

  // Conflicting Page-Gateway entries sharing one stableUrlIdentity remain fail-closed.
  const conflictingMedia = [
    ...media,
    {
      url: "https://rbb-progressive.ard-mcdn.de/synthetic/film-1080.mp4?edition=standard&token=gateway-alt",
      mimeType: "video/mp4",
      audios: [{ kind: "standard", languageCode: "fra" }],
      maxHResolutionPx: 1280,
      maxVResolutionPx: 720,
      originalLanguage: "en" as string | null,
    },
  ];
  expect(ardEdition(conflictingMedia, rotatedUrl)).toBeNull();
  expect(ardDimensions(conflictingMedia, rotatedUrl)).toBeNull();

  mock(tokenPage);
  const rotatedItem: ApiResultItem = {
    ...item,
    url_video_hd: rotatedUrl,
    url_video: "",
    url_video_low: "",
  };
  const facts = await ardSource.enrich(rotatedItem, { budget: new HttpRequestBudget(6, 5_000) });
  expect(facts).toMatchObject({
    sourceModule: "ard",
    audioLanguage: "de",
    width: 1920,
    height: 1080,
    sourceAudioEvidence: {
      provider: "ard_media",
      videoId: id,
      language: "de",
      mediaIdentity: mediaSourceIdentity(rotatedUrl),
    },
  });

  const expanded = await ardSource.enrichRenditions!(rotatedItem, {
    budget: new HttpRequestBudget(6, 5_000),
  });
  expect(expanded).toHaveLength(1);
  expect(expanded![0]).toMatchObject({
    audioLanguage: "de",
    sourceVideoDimensions: [{ url: rotatedUrl, width: 1920, height: 1080 }],
    sourceAudioEvidence: {
      provider: "ard_media",
      videoId: id,
      language: "de",
      mediaIdentity: mediaSourceIdentity(rotatedUrl),
    },
  });
  // Rotated-token match must bind declared availability to the matched Filmliste URL (rights_current),
  // and expired rotated-token items must evaluate to "expired" and be stripped by eligibleRenditionItem.
  expect(sourceAvailabilityState(facts?.sourceAvailability, rotatedUrl)).toBe("rights_current");
  expect(sourceAvailabilityState(expanded![0].sourceAvailability, rotatedUrl)).toBe(
    "rights_current"
  );
  const expiredTokenPage = structuredClone(tokenPage);
  expiredTokenPage.widgets[0].availableTo = "2020-01-01T00:00:00Z";
  mock(expiredTokenPage);
  const expiredFacts = await ardSource.enrich(rotatedItem, {
    budget: new HttpRequestBudget(6, 5_000),
  });
  expect(sourceAvailabilityState(expiredFacts?.sourceAvailability, rotatedUrl)).toBe("expired");
  const expiredExpanded = await ardSource.enrichRenditions!(rotatedItem, {
    budget: new HttpRequestBudget(6, 5_000),
  });
  expect(expiredExpanded).toHaveLength(1);
  expect(sourceAvailabilityState(expiredExpanded![0].sourceAvailability, rotatedUrl)).toBe(
    "expired"
  );
  expect(eligibleRenditionItem(expiredExpanded![0]).url_video_hd).toBe("");
  expect(expanded![0].sourceAudioEvidence).toEqual({
    provider: "ard_media",
    videoId: id,
    language: "de",
    mediaIdentity: mediaSourceIdentity(rotatedUrl),
  });

  // Unknown selector (&audio=other) never matches via enrich or enrichRenditions,
  // and is never injected into sourceAvailability.urls.
  const otherItem: ApiResultItem = {
    ...item,
    url_video_hd: otherSelectorUrl,
    url_video: "",
    url_video_low: "",
  };
  mock(tokenPage);
  const otherFacts = await ardSource.enrich(otherItem, { budget: new HttpRequestBudget(6, 5_000) });
  expect(otherFacts?.audioLanguage).toBeNull();
  expect(otherFacts?.width).toBeNull();
  expect(otherFacts?.height).toBeNull();
  expect(otherFacts?.sourceAudioEvidence).toBeUndefined();
  expect(sourceAvailabilityState(otherFacts?.sourceAvailability, otherSelectorUrl)).toBe("unknown");
  expect(
    await ardSource.enrichRenditions!(otherItem, { budget: new HttpRequestBudget(6, 5_000) })
  ).toBeNull();
});

it("falls back to bounded MP4 header probing for undeclared ctv-videos.daserste.de MP4s while keeping mixed/conflicting audios fail-closed and preserving ard_media evidence contract (O2.3)", async () => {
  const probeableUrl = "https://ctv-videos.daserste.de/synthetic/doku-1080.mp4?token=filmliste-old";
  const probeableGatewayUrl =
    "https://ctv-videos.daserste.de/synthetic/doku-1080.mp4?token=gateway-new";
  const mixedUrl = "https://ctv-videos.daserste.de/synthetic/mixed-1080.mp4";
  const adUndUrl = "https://ctv-videos.daserste.de/synthetic/ad-und.mp4";
  const signUndUrl = "https://ctv-videos.daserste.de/synthetic/sign-und.mp4";
  const mulUrl = "https://ctv-videos.daserste.de/synthetic/mul.mp4";
  const regionalProbeableUrl = "https://rbb-progressive.ard-mcdn.de/synthetic/undeclared-1080.mp4";
  const nonProbeableUrl = "https://unknown-cdn.example.invalid/synthetic/undeclared-1080.mp4";

  expect(isProbeableMp4(probeableUrl)).toBe(true);
  expect(isProbeableMp4(regionalProbeableUrl)).toBe(true);
  expect(isProbeableMp4(nonProbeableUrl)).toBe(false);

  const mp4De = syntheticMp4(1920, 1080, ["deu"]);
  const mp4En = syntheticMp4(1920, 1080, ["eng"]);
  let mp4Buffer = mp4De;
  let rangeCalls = 0;

  let currentPage: unknown = page();
  const buildSingleEntryPage = (
    mediaEntry: Record<string, unknown>,
    ovLanguageCode: string | null = "deu"
  ) => ({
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
            meta: { ovLanguageCode },
            streams: [{ kind: "main", media: [mediaEntry] }],
          },
        },
      },
    ],
  });

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const target = String(input);
      if (target.includes("/page-gateway/")) return Response.json(currentPage);
      rangeCalls++;
      return mp4RangeResponse(mp4Buffer, init!);
    })
  );

  // 1. Matched progressive MP4 with audios: [] and missing dimensions on ctv-videos.daserste.de
  //    resolves audioLanguage + dimensions via MP4 probe, WITHOUT synthesizing ard_media evidence.
  currentPage = buildSingleEntryPage({
    url: probeableGatewayUrl,
    mimeType: "video/mp4",
    audios: [],
  });
  const undeclaredItem: ApiResultItem = {
    ...item,
    url_video_hd: probeableUrl,
    url_video: "",
    url_video_low: "",
  };

  const enrichFacts = await ardSource.enrich(undeclaredItem, {
    budget: new HttpRequestBudget(6, 5_000),
  });
  expect(enrichFacts).toMatchObject({
    sourceModule: "ard",
    audioLanguage: "de",
    originalVersion: false,
    audioDescription: false,
    signLanguage: false,
    clearSpeech: false,
    width: 1920,
    height: 1080,
    videoDimensions: [{ url: probeableUrl, width: 1920, height: 1080 }],
  });
  expect(enrichFacts?.sourceAudioEvidence).toBeUndefined();
  expect(rangeCalls).toBeGreaterThanOrEqual(1);

  rangeCalls = 0;
  const expanded = await ardSource.enrichRenditions!(undeclaredItem, {
    budget: new HttpRequestBudget(6, 5_000),
  });
  expect(expanded).toHaveLength(1);
  expect(expanded![0]).toMatchObject({
    audioLanguage: "de",
    originalVersion: false,
    sourceVideoDimensions: [{ url: probeableUrl, width: 1920, height: 1080 }],
  });
  expect(expanded![0].sourceAudioEvidence).toBeUndefined();
  expect(rangeCalls).toBeGreaterThanOrEqual(1);

  // 2. audios: [{ kind: "standard", languageCode: "und" }] preserves Page-Gateway dims and probes audio.
  rangeCalls = 0;
  currentPage = buildSingleEntryPage({
    url: probeableUrl,
    mimeType: "video/mp4",
    audios: [{ kind: "standard", languageCode: "und" }],
    maxHResolutionPx: 1280,
    maxVResolutionPx: 720,
  });
  const undFacts = await ardSource.enrich(undeclaredItem, {
    budget: new HttpRequestBudget(6, 5_000),
  });
  expect(undFacts).toMatchObject({
    audioLanguage: "de",
    width: 1280,
    height: 720,
  });
  expect(undFacts?.sourceAudioEvidence).toBeUndefined();
  expect(rangeCalls).toBeGreaterThanOrEqual(1);

  // 3. audios: [{ kind: "standard", languageCode: "unknown" }] with ovLanguageCode="eng" + eng MP4 -> OV.
  rangeCalls = 0;
  mp4Buffer = mp4En;
  currentPage = buildSingleEntryPage(
    {
      url: probeableUrl,
      mimeType: "video/mp4",
      audios: [{ kind: "standard", languageCode: "unknown" }],
    },
    "eng"
  );
  const ovFacts = await ardSource.enrich(undeclaredItem, {
    budget: new HttpRequestBudget(6, 5_000),
  });
  expect(ovFacts).toMatchObject({
    audioLanguage: "en",
    originalVersion: true,
    width: 1920,
    height: 1080,
  });
  expect(ovFacts?.sourceAudioEvidence).toBeUndefined();
  mp4Buffer = mp4De;

  // 4. Mixed deu + fra audios on ctv-videos.daserste.de stay strictly fail-closed with 0 MP4 probes
  //    across enrich, enrichRenditions, AND batch enrichSourceAudio (no fallback to genericSource).
  rangeCalls = 0;
  currentPage = buildSingleEntryPage({
    url: mixedUrl,
    mimeType: "video/mp4",
    audios: [
      { kind: "standard", languageCode: "deu" },
      { kind: "standard", languageCode: "fra" },
    ],
  });
  const mixedItem: ApiResultItem = {
    ...item,
    url_video_hd: mixedUrl,
    url_video: "",
    url_video_low: "",
  };
  const mixedFacts = await ardSource.enrich(mixedItem, { budget: new HttpRequestBudget(6, 5_000) });
  expect(mixedFacts?.audioLanguage).toBeNull();
  expect(mixedFacts?.sourceAudioEvidence).toBeUndefined();
  const mixedExpanded = await ardSource.enrichRenditions!(mixedItem, {
    budget: new HttpRequestBudget(6, 5_000),
  });
  expect(mixedExpanded).toHaveLength(1);
  expect(mixedExpanded![0].audioLanguage).toBeUndefined();
  expect(mixedExpanded![0].sourceAudioEvidence).toBeUndefined();
  const mixedBatch = (await enrichSourceAudio([mixedItem], new HttpRequestBudget(6, 5_000))).get(
    mixedItem
  )!;
  expect(mixedBatch).toHaveLength(1);
  expect(mixedBatch[0].audioLanguage).toBeUndefined();
  expect(mixedBatch[0].sourceAudioEvidence).toBeUndefined();
  expect(rangeCalls).toBe(0);

  // 5. Non-standard kinds with und, mul, and non-probeable arbitrary host with audios: [] never probe,
  //    while regional ARD CDN hosts (rbb-progressive.ard-mcdn.de) probe undeclared MP4s without synthesizing ard_media.
  rangeCalls = 0;
  currentPage = buildSingleEntryPage({
    url: regionalProbeableUrl,
    mimeType: "video/mp4",
    audios: [],
  });
  const regionalFacts = await ardSource.enrich(
    { ...item, url_video_hd: regionalProbeableUrl, url_video: "", url_video_low: "" },
    { budget: new HttpRequestBudget(6, 5_000) }
  );
  expect(regionalFacts).toMatchObject({
    audioLanguage: "de",
    width: 1920,
    height: 1080,
  });
  expect(regionalFacts?.sourceAudioEvidence).toBeUndefined();
  expect(rangeCalls).toBeGreaterThanOrEqual(1);

  for (const [targetUrl, audios] of [
    [adUndUrl, [{ kind: "audio-description", languageCode: "und" }]],
    [signUndUrl, [{ kind: "sign-language", languageCode: "und" }]],
    [mulUrl, [{ kind: "standard", languageCode: "mul" }]],
    [nonProbeableUrl, []],
  ] as const) {
    rangeCalls = 0;
    currentPage = buildSingleEntryPage({
      url: targetUrl,
      mimeType: "video/mp4",
      audios: [...audios],
    });
    const candidate: ApiResultItem = {
      ...item,
      url_video_hd: targetUrl,
      url_video: "",
      url_video_low: "",
    };
    const facts = await ardSource.enrich(candidate, { budget: new HttpRequestBudget(6, 5_000) });
    expect(facts?.audioLanguage).toBeNull();
    expect(facts?.sourceAudioEvidence).toBeUndefined();
    expect(rangeCalls).toBe(0);
  }

  // 6. Undeclared MP4 probe omits undeclared false track-kind flags on enrichRenditions so
  //    title-based AD / Clear-Speech / OV filters remain active, and never attaches an OV MP4 track
  //    even when extractArdOriginalAudioTrack yields a valid foreign OV MP4 track.
  rangeCalls = 0;
  const buildUndeclaredWithOvPage = (ovLanguageCode: string | null) => ({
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
            meta: { ovLanguageCode },
            streams: [
              {
                kind: "main",
                media: [
                  {
                    url: probeableGatewayUrl,
                    mimeType: "video/mp4",
                    audios: [],
                  },
                  {
                    url: "https://ctv-videos.daserste.de/synthetic/doku-ov-360.mp4",
                    mimeType: "video/mp4",
                    audios: [{ kind: "standard", languageCode: "fra" }],
                    maxHResolutionPx: 640,
                    maxVResolutionPx: 360,
                  },
                ],
              },
            ],
          },
        },
      },
    ],
  });
  currentPage = buildUndeclaredWithOvPage("fra");
  const adTitledItem: ApiResultItem = {
    ...undeclaredItem,
    title: "Synthetic Film (Audiodeskription)",
  };
  const clearTitledItem: ApiResultItem = {
    ...undeclaredItem,
    title: "Synthetic Film (Klare Sprache)",
  };
  const ovTitledItem: ApiResultItem = {
    ...undeclaredItem,
    title: "Synthetic Film (Originalversion)",
  };
  const adExpanded = (await ardSource.enrichRenditions!(adTitledItem, {
    budget: new HttpRequestBudget(6, 5_000),
  }))!;
  expect(adExpanded).toHaveLength(1);
  expect(adExpanded[0].audioLanguage).toBe("de");
  expect(adExpanded[0].audioDescription).toBeUndefined();
  expect(adExpanded[0].clearSpeech).toBeUndefined();
  expect(adExpanded[0].sourceAudioTracks).toBeUndefined();
  expect(selectLanguageVariants(adExpanded, DEFAULT_LANGUAGE_POLICY)).toEqual([]);

  const clearExpanded = (await ardSource.enrichRenditions!(clearTitledItem, {
    budget: new HttpRequestBudget(6, 5_000),
  }))!;
  expect(clearExpanded[0].clearSpeech).toBeUndefined();
  expect(clearExpanded[0].sourceAudioTracks).toBeUndefined();
  expect(
    selectLanguageVariants(clearExpanded, { ...DEFAULT_LANGUAGE_POLICY, includeClearSpeech: false })
  ).toEqual([]);

  currentPage = buildUndeclaredWithOvPage(null);
  mp4Buffer = mp4En;
  const ovExpanded = (await ardSource.enrichRenditions!(ovTitledItem, {
    budget: new HttpRequestBudget(6, 5_000),
  }))!;
  mp4Buffer = mp4De;
  expect(ovExpanded[0].audioLanguage).toBe("en");
  expect(ovExpanded[0].originalVersion).toBeUndefined();
  expect(selectLanguageVariants(ovExpanded, DEFAULT_LANGUAGE_POLICY)).toEqual([]);
  expect(
    selectLanguageVariants(ovExpanded, { ...DEFAULT_LANGUAGE_POLICY, includeOriginalAudio: true })
  ).toHaveLength(1);

  // 7. Tight HttpRequestBudget(1, 5_000) consumed by Page-Gateway short-circuits MP4 probing cleanly
  //    (0 Range calls) while preserving declared Page-Gateway dimensions.
  rangeCalls = 0;
  currentPage = buildSingleEntryPage({
    url: probeableUrl,
    mimeType: "video/mp4",
    audios: [],
    maxHResolutionPx: 1280,
    maxVResolutionPx: 720,
  });
  const tightFacts = await ardSource.enrich(undeclaredItem, {
    budget: new HttpRequestBudget(1, 5_000),
  });
  expect(tightFacts).toMatchObject({
    audioLanguage: null,
    width: 1280,
    height: 720,
  });
  expect(rangeCalls).toBe(0);

  // 8. HLS .m3u8 URL with audios: [] (even on a probeable host) never invokes MP4 Range probing.
  const hlsOnProbeableHost = "https://ctv-videos.daserste.de/synthetic/master.m3u8";
  rangeCalls = 0;
  currentPage = buildSingleEntryPage({
    url: hlsOnProbeableHost,
    mimeType: "application/vnd.apple.mpegurl",
    audios: [],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input) => {
      const target = String(input);
      if (target.includes("/page-gateway/")) return Response.json(currentPage);
      if (target.endsWith(".m3u8")) return new Response("not-found", { status: 404 });
      rangeCalls++;
      return new Response("unexpected", { status: 500 });
    })
  );
  const hlsFacts = await ardSource.enrich(
    { ...item, url_video_hd: hlsOnProbeableHost, url_video: "", url_video_low: "" },
    { budget: new HttpRequestBudget(6, 5_000) }
  );
  expect(hlsFacts?.audioLanguage).toBeNull();
  expect(rangeCalls).toBe(0);
});

it("accepts canonical base64url ARD UUID, UUID/edition, BRID, and RBB item IDs across enrich and enrichRenditions while rejecting malformed IDs", async () => {
  const encodeId = (raw: string) => Buffer.from(raw, "utf8").toString("base64url");
  const uuidRaw = "066d1f89-4d0a-47f4-bbb2-27e8068f7216";
  const uuidId = encodeId(uuidRaw);
  const uuidAdId = encodeId("2798f547-58e5-4b0c-b58f-762500b39369/audiodeskription");
  const uuidDgsId = encodeId("53e7c183-18bb-4929-a1c3-21c89a0829b2/gebaerdensprache");
  const bridId = encodeId("brid://dra.de/mediathek/publication/40703");
  const rbbId = encodeId("rbb_05bf2b84-1771-453d-bea7-fc2328ca1a4b");
  const rbbPubId = encodeId("rbb_416aaf66-47d8-4ca4-8b3f-b854047b75d5_publication");

  for (const validId of [uuidId, uuidAdId, uuidDgsId, bridId, rbbId, rbbPubId]) {
    expect(ardVideoId(`https://www.ardmediathek.de/video/${validId}`)).toBe(validId);
    expect(ardVideoId(`https://www.ardmediathek.de/video/tatort/hr/${validId}`)).toBe(validId);
    expect(
      ardVideoId(`https://www.ardmediathek.de/video/${validId}?utm_source=feed&utm_medium=rss`)
    ).toBe(validId);
  }

  for (const regionalUrl of [
    `https://www.br.de/mediathek/video/${uuidId}`,
    `https://www.ndr.de/fernsehen/sendungen/extra_3/video/${uuidId}?utm_source=x`,
    `https://www1.wdr.de/mediathek/video/sendungen/quarks/${uuidId}.html`,
    `https://www.swr.de/video/${uuidId}`,
    `https://www.mdr.de/video/${uuidId}`,
    `https://www.rbb-online.de/rbbpraxis/archiv/${rbbId}.html`,
    `https://www.hr-fernsehen.de/sendungen-a-z/tatort/${uuidId}`,
    `https://www.sr.de/sr/mediathek/video/${uuidId}`,
    `https://www.daserste.de/unterhaltung/krimi/tatort/videos/${uuidId}`,
    `https://www.tagesschau.de/multimedia/video/${uuidId}`,
    `https://www.sportschau.de/video/${uuidId}`,
  ]) {
    expect(ardVideoId(regionalUrl)).not.toBeNull();
  }

  for (const invalidWebsite of [
    `https://www.ardmediathek.de/video/${encodeId("arbitrary-non-uuid-id-123456")}`,
    `https://www.ardmediathek.de/video/${encodeId("crid://")}`,
    `https://www.ardmediathek.de/video/${encodeId("crid://   ")}`,
    `https://www.ardmediathek.de/video/${encodeId("crid://example.invalid/bad id")}`,
    `https://www.ardmediathek.de/video/${encodeId("brid://")}`,
    `https://www.ardmediathek.de/video/${encodeId("crid://example.invalid/bad\nid")}`,
    `https://www.ardmediathek.de/video/${encodeId(`${uuidRaw}/../escape`)}`,
    `https://www.ardmediathek.de/video/${encodeId(`${uuidRaw}/a/b`)}`,
    `https://www.ardmediathek.de/video/${encodeId(`${uuidRaw}?x=1`)}`,
    `https://www.ardmediathek.de/video/${encodeId(`rbb_${uuidRaw}/nested`)}`,
    `https://www.ardmediathek.de/video/${uuidId}#fragment`,
    `https://www.ardmediathek.de/video/${uuidId}=`,
    `https://www.br.de.evil.invalid/video/${uuidId}`,
    `https://example.invalid/video/${uuidId}`,
  ]) {
    expect(ardVideoId(invalidWebsite)).toBeNull();
  }

  const standardUrl = `https://hr-progressive.ard-mcdn.de/odinson/tatort/${uuidRaw}/sendeton_1920x1080.mp4`;
  const adUrl = `https://hr-progressive.ard-mcdn.de/odinson/tatort/${uuidRaw}/audiodeskription_1920x1080.mp4`;
  const buildGatewayResponse = (widgetId: string) => ({
    widgets: [
      {
        id: widgetId,
        type: "player_ondemand",
        blockedByLoginOnly: false,
        blockedByFsk: false,
        geoblocked: false,
        availableTo: "2099-12-31T00:00:00Z",
        mediaCollection: {
          embedded: {
            meta: { ovLanguageCode: "deu" },
            streams: [
              {
                kind: "main",
                media: [
                  {
                    url: standardUrl,
                    mimeType: "video/mp4",
                    audios: [{ kind: "standard", languageCode: "deu" }],
                    maxHResolutionPx: 1920,
                    maxVResolutionPx: 1080,
                  },
                  {
                    url: adUrl,
                    mimeType: "video/mp4",
                    audios: [{ kind: "audio-description", languageCode: "deu" }],
                    maxHResolutionPx: 1920,
                    maxVResolutionPx: 1080,
                  },
                ],
              },
            ],
          },
        },
      },
    ],
  });

  // Both bare UUID and UUID/audiodeskription website URLs match, enrich, and verify per exact media URL.
  for (const activeId of [uuidId, uuidAdId]) {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(buildGatewayResponse(activeId))
    );
    vi.stubGlobal("fetch", fetchMock);

    const standardCandidate: ApiResultItem = {
      ...item,
      channel: "HR",
      topic: "Tatort",
      title: "Synthetic Tatort",
      url_website: `https://www.ardmediathek.de/video/${activeId}`,
      url_video_hd: standardUrl,
      url_video: "",
      url_video_low: "",
    };
    expect(ardSource.matches(standardCandidate)).toBe(true);

    const facts = await ardSource.enrich(standardCandidate, {
      budget: new HttpRequestBudget(6, 5_000),
    });
    expect(facts).toMatchObject({
      sourceModule: "ard",
      audioLanguage: "de",
      audioDescription: false,
      originalVersion: false,
      width: 1920,
      height: 1080,
      sourceAudioEvidence: {
        provider: "ard_media",
        videoId: activeId,
        language: "de",
        mediaIdentity: mediaSourceIdentity(standardUrl),
      },
    });

    const expanded = await ardSource.enrichRenditions!(standardCandidate, {
      budget: new HttpRequestBudget(6, 5_000),
    });
    expect(expanded).toHaveLength(1);
    expect(expanded![0]).toMatchObject({
      audioLanguage: "de",
      audioDescription: false,
      sourceVideoDimensions: [{ url: standardUrl, width: 1920, height: 1080 }],
      sourceAudioEvidence: facts!.sourceAudioEvidence,
    });

    // AD media URL on the exact same Page-Gateway item remains strictly classified as audioDescription.
    const adCandidate: ApiResultItem = { ...standardCandidate, url_video_hd: adUrl };
    const adFacts = await ardSource.enrich(adCandidate, {
      budget: new HttpRequestBudget(6, 5_000),
    });
    expect(adFacts).toMatchObject({
      audioLanguage: "de",
      audioDescription: true,
    });
    expect(adFacts?.sourceAudioEvidence).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.ardmediathek.de/page-gateway/pages/ard/item/${activeId}?embedded=true`,
      expect.objectContaining({ redirect: "error" })
    );
  }

  // Foreign player.id mismatch on a UUID Page-Gateway response stays fail-closed.
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () => Response.json(buildGatewayResponse(uuidAdId)))
  );
  const foreignFacts = await ardSource.enrich(
    {
      ...item,
      channel: "HR",
      topic: "Tatort",
      title: "Synthetic Tatort",
      url_website: `https://www.ardmediathek.de/video/${uuidId}`,
      url_video_hd: standardUrl,
      url_video: "",
      url_video_low: "",
    },
    { budget: new HttpRequestBudget(6, 5_000) }
  );
  expect(foreignFacts).toBeNull();
});

it("resolves canonical live ARD renditions when Filmliste carries stale re-encoded build URLs on the same origin (S1.1)", async () => {
  const repubId = Buffer.from("crid://ard.de/planARD_s11-reencoded-film_ganzeSendung").toString(
    "base64url"
  );
  const staleHd =
    "https://ctv-videos.daserste.de/de/2026/08/26/DEGSM272483/DEGSM272483_25515_sendeton_1920x1080-50p-5000kbit.mp4";
  const staleSd =
    "https://ctv-videos.daserste.de/de/2026/08/26/DEGSM272483/DEGSM272483_25515_sendeton_1280x720-50p-3200kbit.mp4";
  const staleLow =
    "https://ctv-videos.daserste.de/de/2026/08/26/DEGSM272483/DEGSM272483_25515_sendeton_640x360-50p-1200kbit.mp4";
  // CinemaScope 1920x800 must still bucket into url_video_hd via resolutionBucket.
  const liveHd =
    "https://ctv-videos.daserste.de/de/2026/11/25/DEGSM272483/DEGSM272483_33025_sendeton_1920x800-50p-5000kbit.mp4";
  const liveSd =
    "https://ctv-videos.daserste.de/de/2026/11/25/DEGSM272483/DEGSM272483_33025_sendeton_1280x720-50p-3200kbit.mp4";
  const liveAdHd =
    "https://ctv-videos.daserste.de/de/2026/11/25/DEGSM272483/DEGSM272483_33025_audiodeskription_1920x1080-50p-5000kbit.mp4";
  const liveOvHd =
    "https://ctv-videos.daserste.de/de/2026/11/25/DEGSM272483/DEGSM272483_33025_originalversion_1920x1080-50p-5000kbit.mp4";

  const repubPage = {
    widgets: [
      {
        id: repubId,
        type: "player_ondemand",
        blockedByLoginOnly: false,
        blockedByFsk: false,
        geoblocked: false,
        availableTo: "2099-02-07T22:59:00Z",
        mediaCollection: {
          embedded: {
            // Note: ovLanguageCode intentionally omitted (matches real Das Erste payload).
            streams: [
              {
                kind: "main",
                media: [
                  {
                    url: liveHd,
                    mimeType: "video/mp4",
                    maxHResolutionPx: 1920,
                    maxVResolutionPx: 800,
                    audios: [{ languageCode: "deu", kind: "standard" }],
                  },
                  {
                    url: liveSd,
                    mimeType: "video/mp4",
                    maxHResolutionPx: 1280,
                    maxVResolutionPx: 720,
                    audios: [{ languageCode: "deu", kind: "standard" }],
                  },
                  {
                    url: liveAdHd,
                    mimeType: "video/mp4",
                    maxHResolutionPx: 1920,
                    maxVResolutionPx: 1080,
                    audios: [{ languageCode: "deu", kind: "audio-description" }],
                  },
                  {
                    url: liveOvHd,
                    mimeType: "video/mp4",
                    maxHResolutionPx: 1920,
                    maxVResolutionPx: 1080,
                    audios: [{ languageCode: "fra", kind: "standard" }],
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
    vi.fn<typeof globalThis.fetch>(async () => Response.json(repubPage))
  );

  const staleStandard: ApiResultItem = {
    ...item,
    channel: "ARD",
    topic: "Die leisen und die großen Töne",
    title: "Die leisen und die großen Töne",
    url_website: `https://www.ardmediathek.de/video/${repubId}`,
    url_video_hd: staleHd,
    url_video: staleSd,
    url_video_low: staleLow,
  };

  const expanded = await ardSource.enrichRenditions!(staleStandard, {
    budget: new HttpRequestBudget(6, 5_000),
  });
  expect(expanded).toHaveLength(2);
  expect(expanded![0]).toMatchObject({
    url_video_hd: liveHd,
    url_video: "",
    url_video_low: "",
    resolvedFromUrl: staleHd,
    audioLanguage: "de",
    audioDescription: false,
    originalVersion: false,
    sourceVideoDimensions: [{ url: liveHd, width: 1920, height: 800 }],
    sourceAudioEvidence: {
      provider: "ard_media",
      videoId: repubId,
      language: "de",
      mediaIdentity: mediaSourceIdentity(liveHd),
    },
  });
  expect(expanded![1]).toMatchObject({
    url_video_hd: "",
    url_video: liveSd,
    url_video_low: "",
    resolvedFromUrl: staleSd,
    audioLanguage: "de",
  });

  // Emitted movie release carries explicit .GERMAN.1080p. and freezes JobSpec.audioLanguage="de" on live URL.
  const movieReleases = generateMatchedMovieRssItems(
    {
      item: expanded![0],
      score: 100,
      titleMatch: "exact",
      durationDiff: 0,
      identityVerified: true,
    },
    {
      tmdbId: 1000866,
      imdbId: "tt30327451",
      title: "En fanfare",
      germanTitle: "Die leisen und die großen Töne",
      aliases: [],
      productionYear: 2024,
      releaseDate: "2024-11-27",
      runtime: 102,
    },
    "best"
  );
  expect(movieReleases).toHaveLength(1);
  expect(movieReleases[0].title).toContain(".GERMAN.1080p.");
  expect(expanded![0].sourceAudioEvidence).toEqual({
    provider: "ard_media",
    videoId: repubId,
    language: "de",
    mediaIdentity: mediaSourceIdentity(liveHd),
  });
  const testSigningKey = Buffer.alloc(32, 0x62);
  const decodedLiveRelease = decodeReleaseFromSearchParams(
    withReleaseSigningKey(
      testSigningKey,
      () => new URL(movieReleases[0].enclosure.url, "http://fixture.invalid").searchParams
    ),
    testSigningKey
  );
  expect(decodedLiveRelease.ok).toBe(true);
  if (decodedLiveRelease.ok) {
    expect(decodedLiveRelease.release.url).toBe(liveHd);
    expect(decodedLiveRelease.release.mediaExpectations).toMatchObject({
      schema: "job_spec_v1",
      transport: "mp4",
      audioLanguage: "de",
    });
  }

  // Single-item ardSource.enrich() stays aligned with enrichRenditions() via resolvedUrl.
  const singleFacts = await ardSource.enrich(staleStandard, {
    budget: new HttpRequestBudget(6, 5_000),
  });
  expect(singleFacts).toMatchObject({
    sourceModule: "ard",
    audioLanguage: "de",
    resolvedUrl: liveHd,
    width: 1920,
    height: 800,
    sourceAudioEvidence: {
      provider: "ard_media",
      videoId: repubId,
      language: "de",
      mediaIdentity: mediaSourceIdentity(liveHd),
    },
  });

  // AD and OV catalogue rows stay strictly edition-isolated (OV tagged originalVersion: true despite absent ovLanguageCode).
  const adExpanded = await ardSource.enrichRenditions!(
    { ...staleStandard, title: "Die leisen und die großen Töne (Audiodeskription)" },
    { budget: new HttpRequestBudget(6, 5_000) }
  );
  expect(adExpanded).toHaveLength(1);
  expect(adExpanded![0]).toMatchObject({
    url_video_hd: liveAdHd,
    audioLanguage: "de",
    audioDescription: true,
  });
  expect(adExpanded![0].sourceAudioEvidence).toBeUndefined();

  const ovExpanded = await ardSource.enrichRenditions!(
    { ...staleStandard, title: "Die leisen und die großen Töne (Originalversion)" },
    { budget: new HttpRequestBudget(6, 5_000) }
  );
  expect(ovExpanded).toHaveLength(1);
  expect(ovExpanded![0]).toMatchObject({
    url_video_hd: liveOvHd,
    audioLanguage: "fr",
    originalVersion: true,
  });
  expect(ovExpanded![0].sourceAudioEvidence).toBeUndefined();

  // DGS catalogue row stays fail-closed (null), never relabeled as German standard.
  expect(
    await ardSource.enrichRenditions!(
      { ...staleStandard, title: "Die leisen und die großen Töne (Gebärdensprache)" },
      { budget: new HttpRequestBudget(6, 5_000) }
    )
  ).toBeNull();

  // Time-gated FSK players report transparent `fsk_time_gated` status instead of permanent `unavailable`,
  // while 404 / 410 / geoblocked players remain `status: "unavailable"` (R5.1a-2).
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        widgets: [{ ...repubPage.widgets[0], blockedByFsk: true }],
      })
    )
  );
  let fskReason: string | null = null;
  expect(
    await ardSource.enrichRenditions!(staleStandard, {
      budget: new HttpRequestBudget(6, 5_000),
      onUnavailableReason: (status) => {
        fskReason = status;
      },
    })
  ).toEqual([]);
  expect(fskReason).toBe("fsk_time_gated");
  expect(
    await ardSource.enrich(staleStandard, { budget: new HttpRequestBudget(6, 5_000) })
  ).toMatchObject({ status: "fsk_time_gated", sourceModule: "ard" });

  for (const statusCode of [404, 410]) {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => new Response("Gone", { status: statusCode }))
    );
    expect(
      await ardSource.enrichRenditions!(staleStandard, { budget: new HttpRequestBudget(6, 5_000) })
    ).toEqual([]);
    expect(
      await ardSource.enrich(staleStandard, { budget: new HttpRequestBudget(6, 5_000) })
    ).toMatchObject({ status: "unavailable", sourceModule: "ard" });
  }

  // Pure foreign-language broadcast: single non-DE language is preserved (never relabeled `de`),
  // while ambiguous multi-language non-DE streams fail closed.
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        widgets: [
          {
            ...repubPage.widgets[0],
            mediaCollection: {
              embedded: {
                meta: { ovLanguageCode: "fra" },
                streams: [
                  {
                    kind: "main",
                    media: [
                      {
                        url: "https://ctv-videos.daserste.de/de/2026/11/25/DEGSM272483/live-fr-only.mp4",
                        mimeType: "video/mp4",
                        maxHResolutionPx: 1920,
                        maxVResolutionPx: 800,
                        audios: [{ kind: "standard", languageCode: "fra" }],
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
  const frOnly = await ardSource.enrichRenditions!(staleStandard, {
    budget: new HttpRequestBudget(6, 5_000),
  });
  expect(frOnly).toHaveLength(1);
  expect(frOnly![0]).toMatchObject({ audioLanguage: "fr", originalVersion: true });

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        widgets: [
          {
            ...repubPage.widgets[0],
            mediaCollection: {
              embedded: {
                streams: [
                  {
                    kind: "main",
                    media: [
                      {
                        url: "https://ctv-videos.daserste.de/de/2026/11/25/DEGSM272483/live-fr.mp4",
                        mimeType: "video/mp4",
                        maxHResolutionPx: 1920,
                        maxVResolutionPx: 800,
                        audios: [{ kind: "standard", languageCode: "fra" }],
                      },
                      {
                        url: "https://ctv-videos.daserste.de/de/2026/11/25/DEGSM272483/live-en.mp4",
                        mimeType: "video/mp4",
                        maxHResolutionPx: 1920,
                        maxVResolutionPx: 800,
                        audios: [{ kind: "standard", languageCode: "eng" }],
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
  expect(
    await ardSource.enrichRenditions!(staleStandard, { budget: new HttpRequestBudget(6, 5_000) })
  ).toBeNull();

  // Multi-language AD without German fails closed instead of picking an arbitrary language.
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        widgets: [
          {
            ...repubPage.widgets[0],
            mediaCollection: {
              embedded: {
                streams: [
                  {
                    kind: "main",
                    media: [
                      {
                        url: "https://ctv-videos.daserste.de/de/2026/11/25/DEGSM272483/live-ad-fr.mp4",
                        mimeType: "video/mp4",
                        maxHResolutionPx: 1920,
                        maxVResolutionPx: 800,
                        audios: [{ kind: "audio-description", languageCode: "fra" }],
                      },
                      {
                        url: "https://ctv-videos.daserste.de/de/2026/11/25/DEGSM272483/live-ad-en.mp4",
                        mimeType: "video/mp4",
                        maxHResolutionPx: 1280,
                        maxVResolutionPx: 720,
                        audios: [{ kind: "audio-description", languageCode: "eng" }],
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
  expect(
    await ardSource.enrichRenditions!(
      { ...staleStandard, title: "Die leisen und die großen Töne (Audiodeskription)" },
      { budget: new HttpRequestBudget(6, 5_000) }
    )
  ).toBeNull();

  // Matched undeclared_mp4 slot (unprobeable host, no dims) must NOT trigger live fallback to a sibling URL.
  const unprobeableStale = "https://unprobeable-cdn.example.invalid/de/2026/08/26/stale.mp4";
  const unprobeableSibling = "https://unprobeable-cdn.example.invalid/de/2026/11/25/sibling.mp4";
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        widgets: [
          {
            ...repubPage.widgets[0],
            mediaCollection: {
              embedded: {
                streams: [
                  {
                    kind: "main",
                    media: [
                      { url: unprobeableStale, mimeType: "video/mp4", audios: [] },
                      {
                        url: unprobeableSibling,
                        mimeType: "video/mp4",
                        maxHResolutionPx: 1920,
                        maxVResolutionPx: 800,
                        audios: [{ kind: "standard", languageCode: "deu" }],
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
  expect(
    await ardSource.enrichRenditions!(
      { ...staleStandard, url_video_hd: unprobeableStale, url_video: "", url_video_low: "" },
      { budget: new HttpRequestBudget(6, 5_000) }
    )
  ).toBeNull();

  // Explicit Page-Gateway sign-language stream resolves DGS fallback with signLanguage: true,
  // omits standard ard_media evidence, stays excluded under default policy, and is selectable
  // only when policy.includeSignLanguage is true (R5.1a-1).
  const liveDgsHd =
    "https://ctv-videos.daserste.de/de/2026/11/25/DEGSM272483/DEGSM272483_33025_gebaerdensprache_1920x1080.mp4";
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        widgets: [
          {
            ...repubPage.widgets[0],
            mediaCollection: {
              embedded: {
                streams: [
                  ...repubPage.widgets[0].mediaCollection.embedded.streams,
                  {
                    kind: "sign-language",
                    media: [
                      {
                        url: liveDgsHd,
                        mimeType: "video/mp4",
                        maxHResolutionPx: 1920,
                        maxVResolutionPx: 1080,
                        audios: [{ languageCode: "deu", kind: "standard" }],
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
  const dgsExpanded = await ardSource.enrichRenditions!(
    {
      ...staleStandard,
      url_website: `https://www.ardmediathek.de/video/${repubId}?utm_source=feed`,
      title: "Die leisen und die großen Töne (Gebärdensprache)",
    },
    { budget: new HttpRequestBudget(6, 5_000) }
  );
  expect(dgsExpanded).toHaveLength(1);
  expect(dgsExpanded![0]).toMatchObject({
    url_video_hd: liveDgsHd,
    audioLanguage: "de",
    signLanguage: true,
  });
  expect(dgsExpanded![0].sourceAudioEvidence).toBeUndefined();
  expect(selectLanguageVariants(dgsExpanded!, DEFAULT_LANGUAGE_POLICY)).toEqual([]);
  expect(
    selectLanguageVariants(dgsExpanded!, { ...DEFAULT_LANGUAGE_POLICY, includeSignLanguage: true })
  ).toHaveLength(1);
});

it("enriches ARD regional URLs and standardizes extractArdOriginalAudioTrack to ISO-639-2 eng (R5.1a-1)", async () => {
  const regId = Buffer.from("crid://ard.de/r51a1-regional-eng").toString("base64url");
  const mainUrl = "https://cdn-storage.br.de/synthetic/main-de-1080p.mp4";
  const ovEnUrl = "https://cdn-storage.br.de/synthetic/ov-en-360p.mp4";
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        widgets: [
          {
            id: regId,
            type: "player_ondemand",
            availableTo: "2099-06-01T00:00:00Z",
            mediaCollection: {
              embedded: {
                meta: { ovLanguageCode: "en" },
                streams: [
                  {
                    kind: "main",
                    media: [
                      {
                        url: mainUrl,
                        mimeType: "video/mp4",
                        maxHResolutionPx: 1920,
                        maxVResolutionPx: 1080,
                        audios: [{ languageCode: "deu", kind: "standard" }],
                      },
                      {
                        url: ovEnUrl,
                        mimeType: "video/mp4",
                        maxHResolutionPx: 640,
                        maxVResolutionPx: 360,
                        audios: [{ languageCode: "eng", kind: "standard" }],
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
  const regionalItem: ApiResultItem = {
    ...item,
    channel: "BR",
    url_website: `https://www.br.de/mediathek/video/${regId}?utm_source=x`,
    url_video_hd: mainUrl,
    url_video: "",
    url_video_low: "",
  };
  expect(ardSource.matches(regionalItem)).toBe(true);
  const facts = await ardSource.enrich(regionalItem, { budget: new HttpRequestBudget(6, 5_000) });
  expect(facts).toMatchObject({
    sourceModule: "ard",
    audioLanguage: "de",
    audioTracks: [
      {
        language: "eng",
        kind: "original",
        url: ovEnUrl,
        label: "Originalton (Englisch)",
      },
    ],
  });
});
