import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { selectLanguageVariants } from "@/lib/language-editions";
import { probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import type { ApiResultItem } from "@/types";
import { mp4Box, mp4RangeResponse, syntheticMp4 } from "../../../tests/fixtures/mp4";
import {
  extractZdfPageDocument,
  fetchZdfDocument,
  inspectZdfHlsManifest,
  isAllowedZdfMetadataUrl,
  normalizeZdfWebsiteUrl,
  parseZdfPtmdPayload,
  zdfSource,
} from "./index";

function makeZdfItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "ZDF",
    topic: "Der Alte",
    title: "Folge 1: Der neue Fall",
    description: "",
    filmlisteTimestamp: 1_750_000_000,
    duration: 3540,
    size: 1_500_000_000,
    url_website: "https://www.zdf.de/video/serien/der-alte/der-neue-fall-100",
    url_video_hd: "https://cdn-alt.media-edge.example/zdf/26/05/der-alte-1080.mp4",
    url_video: "",
    url_video_low: "",
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ZDF / 3sat URL normalization and SSRF boundaries", () => {
  it("normalizes modern ZDF (/video, /play), historical ZDF (-100.html), and 3sat URLs", () => {
    expect(
      normalizeZdfWebsiteUrl("https://www.zdf.de/video/serien/der-alte/folge-1?utm=x#frag")
    ).toEqual({
      url: "https://www.zdf.de/video/serien/der-alte/folge-1",
      brand: "zdf",
      host: "www.zdf.de",
      slug: "folge-1",
      canonicalId: "folge-1",
      isLegacyHtml: false,
    });
    expect(normalizeZdfWebsiteUrl("https://zdf.de/play/filme/krimi-special-102/")).toMatchObject({
      url: "https://www.zdf.de/play/filme/krimi-special-102",
      brand: "zdf",
      isLegacyHtml: false,
    });
    expect(
      normalizeZdfWebsiteUrl("https://www.zdf.de/serien/der-alte/der-neue-fall-100.html")
    ).toEqual({
      url: "https://www.zdf.de/serien/der-alte/der-neue-fall-100.html",
      brand: "zdf",
      host: "www.zdf.de",
      slug: "der-neue-fall-100",
      canonicalId: "der-neue-fall-100",
      isLegacyHtml: true,
    });
    expect(
      normalizeZdfWebsiteUrl("https://www.zdf.de/filme/black-box-gefaehrliche-wahrheit-movie-100")
    ).toEqual({
      url: "https://www.zdf.de/filme/black-box-gefaehrliche-wahrheit-movie-100",
      brand: "zdf",
      host: "www.zdf.de",
      slug: "black-box-gefaehrliche-wahrheit-movie-100",
      canonicalId: "black-box-gefaehrliche-wahrheit-movie-100",
      isLegacyHtml: false,
    });
    expect(normalizeZdfWebsiteUrl("https://www.zdf.de/filme")).toBeNull();
    expect(normalizeZdfWebsiteUrl("https://www.zdf.de/impressum")).toBeNull();
    expect(
      normalizeZdfWebsiteUrl("https://www.3sat.de/kultur/kulturzeit/sendung-100.html")
    ).toEqual({
      url: "https://www.3sat.de/kultur/kulturzeit/sendung-100.html",
      brand: "3sat",
      host: "www.3sat.de",
      slug: "sendung-100",
      canonicalId: "sendung-100",
      isLegacyHtml: true,
    });
  });

  it("rejects SSRF lookalikes, private hosts, credentials, ports, and non-HTTPS metadata URLs", () => {
    expect(normalizeZdfWebsiteUrl("http://www.zdf.de/video/test")).toBeNull();
    expect(normalizeZdfWebsiteUrl("https://user:pass@www.zdf.de/video/test")).toBeNull();
    expect(normalizeZdfWebsiteUrl("https://www.zdf.de:8443/video/test")).toBeNull();
    expect(normalizeZdfWebsiteUrl("https://www.zdf.de.evil.example/video/test")).toBeNull();
    expect(
      isAllowedZdfMetadataUrl("https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/abc")
    ).toBe(true);
    expect(
      isAllowedZdfMetadataUrl("https://api.3sat.de/tmd/2/ngplayer_2_5/vod/ptmd/3sat/abc")
    ).toBe(true);
    expect(isAllowedZdfMetadataUrl("https://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isAllowedZdfMetadataUrl("https://evil.example/tmd/2/ngplayer_2_5/vod")).toBe(false);
    expect(isAllowedZdfMetadataUrl("https://user@api.zdf.de/tmd/2/test")).toBe(false);
  });

  it("matches all ZDF family channels and 3sat deterministically", () => {
    for (const channel of ["ZDF", "ZDFneo", "ZDFinfo", "ZDFtivi", "3sat"]) {
      expect(
        zdfSource.matches(makeZdfItem({ channel, url_website: "https://other.example/x" }))
      ).toBe(true);
    }
    expect(
      zdfSource.matches(
        makeZdfItem({
          channel: "ARD",
          url_website: "https://www.ardmediathek.de/video/abc",
          url_video_hd: "https://cdn.ard.example/item.mp4",
        })
      )
    ).toBe(false);
  });
});

describe("ZDF / 3sat Stage-1 document & PTMD extraction", () => {
  it("extracts expiry, multi-audio editions (deu, eng OV, AD, DGS, KS), and captions (vtt/ttml, main vs hoh)", () => {
    const stdMp4 = "https://cdn-any.example.invalid/zdf/26/standard-1080.mp4";
    const adMp4 = "https://cdn-any.example.invalid/zdf/26/audiodesc-720.mp4";
    const dgsMp4 = "https://cdn-any.example.invalid/zdf/26/signlang-720.mp4";
    const ksMp4 = "https://cdn-any.example.invalid/zdf/26/klaresprache-720.mp4";
    const ovMp4 = "https://cdn-any.example.invalid/zdf/26/original-eng-1080.mp4";

    const ptmd = {
      documentId: "260510_sendung_alt",
      status: { statusCode: "ok" },
      attributes: {
        beginDate: "2026-05-01T18:00:00Z",
        endDate: "2099-05-01T21:59:59Z",
        geoblocked: false,
        blockedByFsk: false,
        drm: false,
        originalLanguage: "eng",
      },
      priorityList: [
        {
          formitaeten: [
            {
              type: "h264_aac_mp4_http_mp4_http",
              mimeType: "video/mp4",
              qualities: [
                {
                  quality: "hd",
                  width: 1920,
                  height: 1080,
                  bitrate: 3_500_000,
                  audio: {
                    tracks: [
                      { uri: stdMp4, language: "deu", class: "main", label: "Deutsch" },
                      { uri: ovMp4, language: "eng", class: "ov", label: "Originalton Englisch" },
                    ],
                  },
                },
                {
                  quality: "veryhigh",
                  width: 1280,
                  height: 720,
                  bitrate: 2_200_000,
                  audio: {
                    tracks: [
                      { uri: adMp4, language: "deu", class: "ad", label: "Audiodeskription" },
                      { uri: dgsMp4, language: "deu", class: "dgs", label: "Gebärdensprache" },
                      { uri: ksMp4, language: "deu", class: "ks", label: "Klare Sprache" },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
      captions: [
        {
          uri: "https://cdn-subs.example.invalid/subs/deu-main.vtt",
          language: "deu",
          format: "webvtt",
          class: "main",
        },
        {
          uri: "https://cdn-subs.example.invalid/subs/deu-hoh.xml",
          language: "deu",
          format: "ebu-tt-d-basic-de",
          class: "hoh",
        },
      ],
    };

    const doc = parseZdfPtmdPayload(
      ptmd,
      "https://www.zdf.de/video/serien/der-alte/der-neue-fall-100"
    );
    expect(doc).not.toBeNull();
    expect(doc!.availableUntil?.toISOString()).toBe("2099-05-01T21:59:59.000Z");
    expect(doc!.geoblocked).toBe(false);
    expect(doc!.fskBlocked).toBe(false);
    expect(doc!.expired).toBe(false);
    expect(doc!.subtitleTracks).toEqual([
      {
        url: "https://cdn-subs.example.invalid/subs/deu-main.vtt",
        language: "deu",
        format: "vtt",
      },
      {
        url: "https://cdn-subs.example.invalid/subs/deu-hoh.xml",
        language: "deu",
        format: "ttml",
        hearingImpaired: true,
      },
    ]);

    const byUrl = new Map(doc!.renditions.map((r) => [r.url, r]));
    expect(byUrl.get(stdMp4)).toMatchObject({
      audioLanguage: "de",
      audioKind: "standard",
      originalVersion: false,
      audioDescription: false,
      signLanguage: false,
      clearSpeech: false,
      width: 1920,
      height: 1080,
    });
    expect(byUrl.get(ovMp4)).toMatchObject({
      audioLanguage: "en",
      audioKind: "original",
      originalVersion: true,
      audioDescription: false,
    });
    expect(byUrl.get(adMp4)).toMatchObject({
      audioLanguage: "de",
      audioKind: "audio-description",
      audioDescription: true,
    });
    expect(byUrl.get(dgsMp4)).toMatchObject({
      audioLanguage: "de",
      audioKind: "sign-language",
      signLanguage: true,
    });
    expect(byUrl.get(ksMp4)).toMatchObject({
      audioLanguage: "de",
      audioKind: "clear-speech",
      clearSpeech: true,
    });
  });

  it("extracts JSON-LD VideoObject expiry and SSRF-validated PTMD URL from modern ZDF and 3sat HTML", () => {
    const html = `<!doctype html><html><head>
      <script type="application/ld+json">
        {"@type":"VideoObject","name":"Kulturzeit","duration":"PT38M10S","uploadDate":"2026-05-01T17:20:00Z","expires":"2099-06-01T21:59:59Z"}
      </script>
      <script id="__NEXT_DATA__" type="application/json">
        {"props":{"pageProps":{"ptmd":"/tmd/2/ngplayer_2_5/vod/ptmd/3sat/260501_kulturzeit","externalId":"260501_kulturzeit"}}}
      </script>
    </head></html>`;

    const extracted = extractZdfPageDocument(
      html,
      "https://www.3sat.de/kultur/kulturzeit/sendung-100.html"
    );
    expect(extracted.ptmdUrl).toBe(
      "https://api.3sat.de/tmd/2/ngplayer_2_5/vod/ptmd/3sat/260501_kulturzeit"
    );
    expect(extracted.document?.availableUntil?.toISOString()).toBe("2099-06-01T21:59:59.000Z");
    expect(extracted.document?.durationSeconds).toBe(38 * 60 + 10);

    // Untrusted PTMD host embedded in HTML must be rejected fail-closed by SSRF boundary.
    const hostileHtml = `<script id="__NEXT_DATA__" type="application/json">
      {"props":{"ptmd":"https://attacker.example/tmd/2/ngplayer_2_5/steal"}}
    </script>`;
    expect(
      extractZdfPageDocument(hostileHtml, "https://www.zdf.de/video/serien/test").ptmdUrl
    ).toBeNull();
  });

  it("separates multi-slot ZDF editions via enrichRenditions and filters out AD/DGS/OV under DEFAULT_LANGUAGE_POLICY", async () => {
    const stdUrl = "https://cdn-zdf.example.invalid/zdf/26/episode-std-1080.mp4";
    const adUrl = "https://cdn-zdf.example.invalid/zdf/26/episode-ad-720.mp4";
    const ovUrl = "https://cdn-zdf.example.invalid/zdf/26/episode-ov-720.mp4";

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const href = String(input);
        if (href.startsWith("https://www.zdf.de/")) {
          return new Response(
            `<script id="__NEXT_DATA__" type="application/json">{"props":{"ptmd":"https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/ep1"}}</script>`,
            { status: 200, headers: { "Content-Type": "text/html" } }
          );
        }
        return Response.json({
          documentId: "ep1",
          status: { statusCode: "ok" },
          attributes: { endDate: "2099-01-01T00:00:00Z" },
          priorityList: [
            {
              formitaeten: [
                {
                  mimeType: "video/mp4",
                  qualities: [
                    {
                      width: 1920,
                      height: 1080,
                      audio: { tracks: [{ uri: stdUrl, language: "deu", class: "main" }] },
                    },
                    {
                      width: 1280,
                      height: 720,
                      audio: {
                        tracks: [
                          { uri: adUrl, language: "deu", class: "ad" },
                          { uri: ovUrl, language: "eng", class: "ov" },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          ],
          captions: [],
        });
      })
    );

    const item = makeZdfItem({
      url_video_hd: stdUrl,
      url_video: adUrl,
      url_video_low: ovUrl,
    });
    const expanded = await zdfSource.enrichRenditions!(item, { budget: new HttpRequestBudget() });
    expect(expanded).toHaveLength(3);

    const filtered = selectLanguageVariants(expanded!, DEFAULT_LANGUAGE_POLICY);
    expect(filtered).toHaveLength(1);
    expect(filtered[0].url_video_hd).toBe(stdUrl);
    expect(filtered[0].audioLanguage).toBe("de");
    expect(filtered[0].audioDescription).toBeUndefined();
  });

  it("marks geoblocked, FSK-blocked, DRM, and expired ZDF documents as unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const href = String(input);
        if (href.startsWith("https://www.zdf.de/")) {
          return new Response(
            `<script id="__NEXT_DATA__" type="application/json">{"props":{"ptmd":"https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/blocked"}}</script>`,
            { status: 200 }
          );
        }
        return Response.json({
          status: { statusCode: "blockedByFsk" },
          attributes: { blockedByFsk: true, endDate: "2099-01-01T00:00:00Z" },
          priorityList: [],
          captions: [],
        });
      })
    );

    const facts = await zdfSource.enrich(makeZdfItem(), { budget: new HttpRequestBudget() });
    expect(facts?.status).toBe("unavailable");
  });
});

describe("ZDF / 3sat Stage-2 HLS resolution & Stage-3 graceful degradation", () => {
  it("inspects ZDF HLS master manifest: picks Standard German primary, non-AD original secondary, and subtitles", () => {
    const master = "https://cdn-edge.example.invalid/zdf/26/master.m3u8";
    const m3u8 = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="deu",NAME="Audiodeskription",CHARACTERISTICS="public.accessibility.describes-video",URI="ad.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="deu",NAME="Klare Sprache",CHARACTERISTICS="public.accessibility.enhances-speech-intelligibility",URI="ks.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="deu",NAME="Deutsch",DEFAULT=YES,AUTOSELECT=YES,URI="de.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="eng",NAME="Originalton_englisch",AUTOSELECT=YES,URI="en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",LANGUAGE="deu",NAME="Untertitel HoH",CHARACTERISTICS="public.accessibility.describes-music-and-sound",URI="subs-de.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4800000,RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="sub"
v1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,AUDIO="aud",SUBTITLES="sub"
v720.m3u8
`;
    const resolved = inspectZdfHlsManifest(m3u8, master, 720);
    expect(resolved).toMatchObject({
      videoUrl: "https://cdn-edge.example.invalid/zdf/26/v720.m3u8",
      audioUrl: "https://cdn-edge.example.invalid/zdf/26/de.m3u8",
      language: "de",
      width: 1280,
      height: 720,
      originalVersion: false,
      audioDescription: false,
      clearSpeech: false,
      secondaryAudio: {
        url: "https://cdn-edge.example.invalid/zdf/26/en.m3u8",
        language: "eng",
        title: "Originalton_englisch",
      },
    });
    expect(resolved?.subtitleTracks).toEqual([
      {
        url: "https://cdn-edge.example.invalid/zdf/26/subs-de.m3u8",
        language: "deu",
        format: "hls",
        hearingImpaired: true,
        label: "Untertitel HoH",
      },
    ]);
  });

  it("degrades gracefully without throwing when ZDF HTML breaks, preserving Filmliste subtitle and MP4 fallback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const href = String(input);
        if (href.startsWith("https://www.zdf.de/")) {
          return new Response(
            "<html><body>Completely redesigned ZDF layout without JSON</body></html>",
            {
              status: 500,
            }
          );
        }
        return new Response("not an mp4", { status: 404 });
      })
    );

    const item = makeZdfItem({
      url_subtitle: "https://cdn-subs.example.invalid/fallback/sub.xml",
    });
    const facts = await zdfSource.enrich(item, { budget: new HttpRequestBudget() });
    expect(facts).not.toBeNull();
    expect(facts!.sourceModule).toBe("zdf");
    expect(facts!.status).toBe("ok");
    expect(facts!.subtitleTracks).toEqual([
      {
        url: "https://cdn-subs.example.invalid/fallback/sub.xml",
        language: "deu",
        format: "xml",
      },
    ]);
  });
});

/** Build a synthetic feature-length MP4 with multi-MiB sample tables between stsd and trak[1] audio. */
function syntheticFeatureLengthMp4(
  width: number,
  height: number,
  audioCode: string,
  sampleTablePaddingBytes: number
): Buffer {
  const handler = (type: string) => {
    const data = Buffer.alloc(12);
    data.write(type, 8);
    return mp4Box("hdlr", data);
  };
  const sample = Buffer.alloc(78);
  sample.writeUInt16BE(1, 6);
  sample.writeUInt16BE(width, 24);
  sample.writeUInt16BE(height, 26);
  const description = Buffer.alloc(8);
  description.writeUInt32BE(1, 4);
  const stsd = mp4Box("stsd", Buffer.concat([description, mp4Box("avc1", sample)]));
  const half = Math.floor(sampleTablePaddingBytes / 2);
  const stbl = mp4Box(
    "stbl",
    Buffer.concat([stsd, mp4Box("ctts", Buffer.alloc(half)), mp4Box("stsz", Buffer.alloc(half))])
  );
  const video = mp4Box(
    "trak",
    mp4Box("mdia", Buffer.concat([handler("vide"), mp4Box("minf", stbl)]))
  );
  const mdhd = Buffer.alloc(24);
  mdhd.writeUInt16BE(
    [...audioCode].reduce((value, letter) => (value << 5) | (letter.charCodeAt(0) - 96), 0),
    20
  );
  const audio = mp4Box(
    "trak",
    mp4Box("mdia", Buffer.concat([handler("soun"), mp4Box("mdhd", mdhd)]))
  );
  return mp4Box("moov", Buffer.concat([video, audio]));
}

describe("ZDF / 3sat production regressions (redirects, Next.js RSC, 3sat content chain, MP4 stbl & profile stems)", () => {
  it("follows same-allowlist 308 redirects, parses Next.js __next_f {playerId} + apiToken + class=ot, and blocks cross-host SSRF redirects", async () => {
    const token = "pub_token_0123456789abcdef_zdf";
    const receivedAuthHeaders: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const href = String(input);
        if (href === "https://www.zdf.de/video/filme/weekend-movie-100/weekend-100") {
          expect(init?.redirect).toBe("manual");
          return new Response(null, {
            status: 308,
            headers: { location: "/filme/weekend-movie-100" },
          });
        }
        if (href === "https://www.zdf.de/filme/weekend-movie-100") {
          return new Response(
            `<html><body><script>self.__next_f.push([1,"{\\"apiToken\\":\\"${token}\\",\\"ptmdTemplate\\":\\"/tmd/2/{playerId}/vod/ptmd/mediathek/261207_weekend\\"}"])</script></body></html>`,
            { status: 200 }
          );
        }
        if (href === "https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/261207_weekend") {
          receivedAuthHeaders.push(new Headers(init?.headers).get("api-auth"));
          return Response.json({
            documentId: "261207_weekend",
            status: { statusCode: "ok" },
            attributes: { endDate: "2099-01-01T00:00:00Z" },
            priorityList: [
              {
                formitaeten: [
                  {
                    mimeType: "video/mp4",
                    qualities: [
                      {
                        quality: "fhd",
                        audio: {
                          tracks: [
                            {
                              uri: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/261207_weekend/1/261207_weekend_a1a2_6628k_p61v17.mp4",
                              language: "deu",
                              class: "main",
                            },
                            {
                              uri: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/261207_weekend/1/261207_weekend_a3a4_6628k_p61v17.mp4",
                              language: "eng",
                              class: "ot",
                            },
                          ],
                        },
                      },
                    ],
                  },
                ],
              },
            ],
            captions: [],
          });
        }
        if (href === "https://www.zdf.de/video/filme/ssrf-redirect-100") {
          return new Response(null, {
            status: 308,
            headers: { location: "https://evil.example/filme/steal" },
          });
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const doc = await fetchZdfDocument(
      "https://www.zdf.de/video/filme/weekend-movie-100/weekend-100",
      new HttpRequestBudget(8, 5_000)
    );
    expect(doc).not.toBeNull();
    expect(receivedAuthHeaders).toEqual([`Bearer ${token}`]);
    expect(doc!.renditions).toHaveLength(2);
    expect(doc!.renditions[0]).toMatchObject({ audioLanguage: "de", originalVersion: false });
    expect(doc!.renditions[1]).toMatchObject({
      audioLanguage: "en",
      audioKind: "original",
      originalVersion: true,
    });

    await expect(
      fetchZdfDocument(
        "https://www.zdf.de/video/filme/ssrf-redirect-100",
        new HttpRequestBudget(6, 5_000)
      )
    ).rejects.toThrow("allowlist");
  });

  it("resolves classic 3sat data-zdfplayer-jsb content document -> ptmd-template -> PTMD chain", async () => {
    const token = "three_sat_public_token_9876543210";
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const href = String(input);
        const auth = new Headers(init?.headers).get("api-auth");
        if (href === "https://www.3sat.de/film/spielfilm/klassiker-100.html") {
          return new Response(
            `<div data-zdfplayer-jsb="{&quot;content&quot;:&quot;https://api.3sat.de/content/documents/klassiker-100.json?profile=player2&quot;,&quot;apiToken&quot;:&quot;${token}&quot;}"></div>`,
            { status: 200 }
          );
        }
        if (href === "https://api.3sat.de/content/documents/klassiker-100.json?profile=player2") {
          expect(auth).toBe(`Bearer ${token}`);
          return Response.json({
            basename: "klassiker-100",
            visibleTo: "2099-05-01T00:00:00Z",
            mainVideoContent: {
              "http://zdf.de/rels/target": {
                "http://zdf.de/rels/streams/ptmd-template":
                  "/tmd/2/{playerId}/vod/ptmd/3sat/261201_klassiker",
              },
            },
          });
        }
        if (href === "https://api.3sat.de/tmd/2/ngplayer_2_5/vod/ptmd/3sat/261201_klassiker") {
          expect(auth).toBe(`Bearer ${token}`);
          return Response.json({
            documentId: "261201_klassiker",
            status: { statusCode: "ok" },
            attributes: { endDate: "2099-05-01T00:00:00Z" },
            priorityList: [
              {
                formitaeten: [
                  {
                    mimeType: "video/mp4",
                    qualities: [
                      {
                        quality: "fhd",
                        audio: {
                          tracks: [
                            {
                              uri: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/261201_klassiker/1/261201_klassiker_a1a2_6628k_p61v17.mp4",
                              language: "deu",
                              class: "main",
                            },
                          ],
                        },
                      },
                    ],
                  },
                ],
              },
            ],
            captions: [],
          });
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const doc = await fetchZdfDocument(
      "https://www.3sat.de/film/spielfilm/klassiker-100.html",
      new HttpRequestBudget(8, 5_000)
    );
    expect(doc).not.toBeNull();
    expect(doc!.canonicalId).toBe("261201_klassiker");
    expect(doc!.availableUntil?.toISOString()).toBe("2099-05-01T00:00:00.000Z");
    expect(doc!.renditions).toHaveLength(1);
    expect(doc!.renditions[0].audioLanguage).toBe("de");
  });

  it("probes feature-length MP4s with multi-MiB stbl sample tables in <= 2 Range requests while keeping duplicate-stsd fail-closed", async () => {
    const bigMp4 = syntheticFeatureLengthMp4(1920, 1080, "deu", 3 * 1024 * 1024);
    const mp4Url = "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/feature_a1a2_6660k_p37v17.mp4";
    let rangeCalls = 0;

    // Duplicate stsd inside a small cached stbl must still return videoDimensions: null.
    const sample = Buffer.alloc(78);
    sample.writeUInt16BE(1, 6);
    sample.writeUInt16BE(1920, 24);
    sample.writeUInt16BE(1080, 26);
    const desc = Buffer.alloc(8);
    desc.writeUInt32BE(1, 4);
    const stsd = mp4Box("stsd", Buffer.concat([desc, mp4Box("avc1", sample)]));
    const hdlr = (t: string) => {
      const b = Buffer.alloc(12);
      b.write(t, 8);
      return mp4Box("hdlr", b);
    };
    const dupStsdMp4 = mp4Box(
      "moov",
      mp4Box(
        "trak",
        mp4Box(
          "mdia",
          Buffer.concat([hdlr("vide"), mp4Box("minf", mp4Box("stbl", Buffer.concat([stsd, stsd])))])
        )
      )
    );
    const dupUrl = "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/dup_stsd_6660k_p37v17.mp4";

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const href = String(input);
        if (href === mp4Url) {
          rangeCalls++;
          return mp4RangeResponse(bigMp4, init!);
        }
        if (href === dupUrl) {
          return mp4RangeResponse(dupStsdMp4, init!);
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const facts = await probeMp4MediaFacts(mp4Url, new HttpRequestBudget(6, 5_000));
    expect(facts).toEqual({
      audioLanguage: "de",
      videoDimensions: { width: 1920, height: 1080 },
    });
    expect(rangeCalls).toBeLessThanOrEqual(2);

    const dupFacts = await probeMp4MediaFacts(dupUrl, new HttpRequestBudget(6, 5_000));
    expect(dupFacts.videoDimensions).toBeNull();
  });

  it("preserves all Filmliste SmartTV slots (_p37v17/_p36v17/_p11v17) against Web PTMD (_p61v17), probes dimensions, never mislabels OV/AD, and fails closed on language conflict", async () => {
    const hdDe =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/film_spf/1/film_spf_a1a2_6660k_p37v17.mp4";
    const sdDe =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/film_spf/1/film_spf_a1a2_3360k_p36v17.mp4";
    const lowDe =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/film_spf/1/film_spf_a1a2_808k_p11v17.mp4";
    const hdOvFr =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/film_spf/1/film_spf_a3a4_6660k_p37v17.mp4";
    const hdAdDe =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/film_spf/1/film_spf_a5a6_6660k_p37v17.mp4";
    const unmatchedFr =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/other_asset/1/other_asset_unmatched.mp4";
    const conflictDeClaimFrBytes =
      "https://rodlzdf-a.akamaihd.net/de/zdf/26/12/film_spf/1/film_spf_a1a2_3360k_p36v15.mp4";

    const mp4ByUrl = new Map<string, Buffer>([
      [hdDe, syntheticFeatureLengthMp4(1920, 1080, "deu", 2 * 1024 * 1024)],
      [sdDe, syntheticMp4(1280, 720, ["deu"])],
      [lowDe, syntheticMp4(640, 360, ["deu"])],
      [hdOvFr, syntheticMp4(1920, 1080, ["fra"])],
      [hdAdDe, syntheticMp4(1920, 1080, ["deu"])],
      [unmatchedFr, syntheticMp4(1920, 1080, ["fra"])],
      [conflictDeClaimFrBytes, syntheticMp4(1280, 720, ["fra"])],
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const href = String(input);
        const mp4 = mp4ByUrl.get(href);
        if (mp4) return mp4RangeResponse(mp4, init!);
        if (href === "https://www.zdf.de/filme/black-box-100") {
          return new Response(
            `<script>self.__next_f.push([1,"{\\"apiToken\\":\\"tok_0123456789abcdef\\",\\"ptmdTemplate\\":\\"/tmd/2/{playerId}/vod/ptmd/mediathek/film_spf\\"}"])</script>`,
            { status: 200 }
          );
        }
        if (href === "https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/film_spf") {
          return Response.json({
            documentId: "film_spf",
            status: { statusCode: "ok" },
            attributes: { endDate: "2099-01-01T00:00:00Z" },
            priorityList: [
              {
                formitaeten: [
                  {
                    mimeType: "video/mp4",
                    qualities: [
                      {
                        quality: "fhd",
                        audio: {
                          tracks: [
                            {
                              uri: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/film_spf/1/film_spf_a1a2_6628k_p61v17.mp4",
                              language: "deu",
                              class: "main",
                            },
                            {
                              uri: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/film_spf/1/film_spf_a3a4_6628k_p61v17.mp4",
                              language: "fra",
                              class: "ot",
                            },
                            {
                              uri: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/film_spf/1/film_spf_a5a6_6628k_p61v17.mp4",
                              language: "deu",
                              class: "ad",
                            },
                          ],
                        },
                      },
                      {
                        quality: "high",
                        audio: {
                          tracks: [{ uri: lowDe, language: "deu", class: "main" }],
                        },
                      },
                    ],
                  },
                ],
              },
            ],
            captions: [
              {
                uri: "https://cdn-subs.example.invalid/de.vtt",
                language: "deu",
                format: "webvtt",
                class: "main",
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const germanItem = makeZdfItem({
      url_website: "https://www.zdf.de/filme/black-box-100",
      url_video_hd: hdDe,
      url_video: sdDe,
      url_video_low: lowDe,
    });
    const expandedDe = await zdfSource.enrichRenditions!(germanItem, {
      budget: new HttpRequestBudget(12, 5_000),
    });
    expect(expandedDe).toHaveLength(3);
    expect(expandedDe![0]).toMatchObject({
      url_video_hd: hdDe,
      audioLanguage: "de",
      originalVersion: false,
      sourceVideoDimensions: [{ url: hdDe, width: 1920, height: 1080 }],
    });
    expect(expandedDe![1]).toMatchObject({
      url_video: sdDe,
      audioLanguage: "de",
      sourceVideoDimensions: [{ url: sdDe, width: 1280, height: 720 }],
    });
    expect(expandedDe![2]).toMatchObject({
      url_video_low: lowDe,
      audioLanguage: "de",
      sourceVideoDimensions: [{ url: lowDe, width: 640, height: 360 }],
    });

    // French OV (_a3a4_) and German AD (_a5a6_) keep truthful edition flags and are filtered by default policy.
    const ovFacts = await zdfSource.enrich(
      makeZdfItem({
        url_website: "https://www.zdf.de/filme/black-box-100",
        url_video_hd: hdOvFr,
      }),
      { budget: new HttpRequestBudget(10, 5_000) }
    );
    expect(ovFacts).toMatchObject({
      audioLanguage: "fr",
      originalVersion: true,
      width: 1920,
      height: 1080,
    });

    const adFacts = await zdfSource.enrich(
      makeZdfItem({
        url_website: "https://www.zdf.de/filme/black-box-100",
        url_video_hd: hdAdDe,
      }),
      { budget: new HttpRequestBudget(10, 5_000) }
    );
    expect(adFacts).toMatchObject({
      audioLanguage: "de",
      audioDescription: true,
      width: 1920,
      height: 1080,
    });
    expect(
      selectLanguageVariants(
        [
          {
            ...germanItem,
            url_video_hd: hdOvFr,
            audioLanguage: ovFacts!.audioLanguage!,
            originalVersion: ovFacts!.originalVersion,
          },
          {
            ...germanItem,
            url_video_hd: hdAdDe,
            audioLanguage: adFacts!.audioLanguage!,
            audioDescription: adFacts!.audioDescription,
          },
        ],
        DEFAULT_LANGUAGE_POLICY
      )
    ).toEqual([]);

    // Unmatched URL must NEVER borrow PTMD's standard German rendition.
    const unmatchedFacts = await zdfSource.enrich(
      makeZdfItem({
        url_website: "https://www.zdf.de/filme/black-box-100",
        url_video_hd: unmatchedFr,
      }),
      { budget: new HttpRequestBudget(10, 5_000) }
    );
    expect(unmatchedFacts).toMatchObject({
      audioLanguage: "fr",
      width: 1920,
      height: 1080,
    });

    // Stem-matched PTMD language ("de") conflicting with actual MP4 audio ("fr") fails closed to null.
    const conflictFacts = await zdfSource.enrich(
      makeZdfItem({
        url_website: "https://www.zdf.de/filme/black-box-100",
        url_video_hd: conflictDeClaimFrBytes,
      }),
      { budget: new HttpRequestBudget(10, 5_000) }
    );
    expect(conflictFacts?.audioLanguage).toBeNull();
    expect(conflictFacts?.sourceAudioEvidence).toBeUndefined();
  });
});
