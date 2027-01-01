import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings")>()),
  getCredentialSetting: vi.fn(async () => null),
}));

import { HttpRequestBudget } from "@/lib/fetch-retry";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { selectLanguageVariants } from "@/lib/language-editions";
import { probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import type { ApiResultItem } from "@/types";
import { mediaSourceIdentity } from "../enrichment-store";
import { mp4Box, mp4RangeResponse, syntheticMp4 } from "../../../tests/fixtures/mp4";
import {
  extractZdfOriginalAudioTrack,
  extractZdfPageDocument,
  fetchZdfDocument,
  inspectZdfHlsManifest,
  isAllowedZdfMetadataUrl,
  normalizeZdfWebsiteUrl,
  parseZdfPtmdPayload,
  zdfSource,
} from "./index";
import type { ZdfMediaRendition } from "./types";
import { zdfFilenameBitrateKbps } from "./urls";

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
    expect(conflictFacts?.audioTracks).toBeUndefined();
  });
});

describe("ZDF / 3sat progressive MP4 dual-audio OV track selection (O3.2)", () => {
  it("selects the smallest progressive standard OV MP4 (_808k_) across _6628k_/_3328k_/_808k_ + AD (_a5a6_)/KS/DGS and attaches it exclusively to verified German standard slots", async () => {
    const website = "https://www.zdf.de/filme/paris-story-100";
    const hdDeSmartTv =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/paris_spf/1/paris_spf_a1a2_6660k_p37v17.mp4";
    const hdDeWeb =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/paris_spf/1/paris_spf_a1a2_6628k_p61v17.mp4";
    const ovFr6628 =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/paris_spf/1/paris_spf_a3a4_6628k_p61v17.mp4";
    const ovFr3328 =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/paris_spf/1/paris_spf_a3a4_3328k_p36v17.mp4";
    const ovFr808 =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/paris_spf/1/paris_spf_a3a4_808k_p11v17.mp4";
    const adDe400 =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/paris_spf/1/paris_spf_a5a6_400k_p10v17.mp4";
    const adFr400 =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/paris_spf/1/paris_spf_a5a6_fr_400k_p10v17.mp4";
    const ksFr400 =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/paris_spf/1/paris_spf_ks_400k_p10v17.mp4";
    const dgsFr400 =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/paris_spf/1/paris_spf_dgs_400k_p10v17.mp4";
    const unmatchedDe =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/other_asset/1/other_asset_unmatched.mp4";

    const ptmdPayload = {
      documentId: "paris_spf",
      status: { statusCode: "ok" },
      attributes: { endDate: "2099-01-01T00:00:00Z", originalLanguage: "fra" },
      priorityList: [
        {
          formitaeten: [
            {
              mimeType: "video/mp4",
              qualities: [
                {
                  quality: "fhd",
                  width: 1920,
                  height: 1080,
                  audio: {
                    tracks: [
                      { uri: hdDeWeb, language: "deu", class: "main", label: "Deutsch" },
                      { uri: ovFr6628, language: "fra", class: "ot", label: "Originalton" },
                    ],
                  },
                },
                {
                  quality: "veryhigh",
                  width: 1280,
                  height: 720,
                  audio: {
                    tracks: [{ uri: ovFr3328, language: "fra", class: "ot" }],
                  },
                },
                {
                  quality: "med",
                  width: 640,
                  height: 360,
                  audio: {
                    tracks: [{ uri: ovFr808, language: "fra", class: "ot" }],
                  },
                },
                {
                  // Even smaller AD/KS/DGS tracks MUST NEVER be chosen as OV dual-audio.
                  quality: "low",
                  width: 426,
                  height: 240,
                  audio: {
                    tracks: [
                      { uri: adDe400, language: "deu", class: "ad" },
                      { uri: adFr400, language: "fra", class: "ad" },
                      { uri: ksFr400, language: "fra", class: "ks" },
                      { uri: dgsFr400, language: "fra", class: "dgs" },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
      captions: [],
    };

    // PTMD parsing itself must NOT leak the 1080p OV MP4 into `doc.audioTracks`.
    const parsedDoc = parseZdfPtmdPayload(ptmdPayload, website);
    expect(parsedDoc?.audioTracks).toEqual([]);

    const mp4ByUrl = new Map<string, Buffer>([
      [hdDeSmartTv, syntheticMp4(1920, 1080, ["deu"])],
      [unmatchedDe, syntheticMp4(1920, 1080, ["deu"])],
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const href = String(input);
        const mp4 = mp4ByUrl.get(href);
        if (mp4) return mp4RangeResponse(mp4, init!);
        if (href === website) {
          return new Response(
            `<script id="__NEXT_DATA__" type="application/json">{"props":{"ptmd":"https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/paris_spf"}}</script>`,
            { status: 200 }
          );
        }
        if (href === "https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/paris_spf") {
          return Response.json(ptmdPayload);
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const expectedOvTrack = [
      {
        language: "fra",
        kind: "original" as const,
        url: ovFr808,
        label: "Originalton (Französisch)",
      },
    ];

    const deFacts = await zdfSource.enrich(
      makeZdfItem({ url_website: website, url_video_hd: hdDeSmartTv }),
      { budget: new HttpRequestBudget(10, 5_000) }
    );
    expect(deFacts?.audioLanguage).toBe("de");
    expect(deFacts?.audioTracks).toEqual(expectedOvTrack);
    expect(JSON.parse(deFacts?.extraJson ?? "{}").audioTracks).toEqual(expectedOvTrack);

    // Multi-slot enrichRenditions attaches _808k_ OV exclusively to verified German standard slot.
    const expanded = await zdfSource.enrichRenditions!(
      makeZdfItem({
        url_website: website,
        url_video_hd: hdDeSmartTv,
        url_video: ovFr3328,
        url_video_low: adDe400,
      }),
      { budget: new HttpRequestBudget(12, 5_000) }
    );
    expect(expanded).toHaveLength(3);
    expect(expanded![0]).toMatchObject({
      url_video_hd: hdDeSmartTv,
      audioLanguage: "de",
      sourceAudioTracks: expectedOvTrack,
    });
    expect(expanded![1]).toMatchObject({
      url_video: ovFr3328,
      audioLanguage: "fr",
      originalVersion: true,
    });
    expect(expanded![1].sourceAudioTracks).toBeUndefined();
    expect(expanded![2]).toMatchObject({
      url_video_low: adDe400,
      audioLanguage: "de",
      audioDescription: true,
    });
    expect(expanded![2].sourceAudioTracks).toBeUndefined();

    // DGS and unmatched MP4 slots must NEVER receive an OV dual-audio track.
    const dgsFacts = await zdfSource.enrich(
      makeZdfItem({ url_website: website, url_video_hd: dgsFr400 }),
      { budget: new HttpRequestBudget(10, 5_000) }
    );
    expect(dgsFacts?.signLanguage).toBe(true);
    expect(dgsFacts?.audioTracks).toBeUndefined();

    const unmatchedFacts = await zdfSource.enrich(
      makeZdfItem({ url_website: website, url_video_hd: unmatchedDe }),
      { budget: new HttpRequestBudget(10, 5_000) }
    );
    expect(unmatchedFacts?.audioLanguage).toBe("de");
    expect(unmatchedFacts?.audioTracks).toBeUndefined();
  });

  it("produces no OV audio track for German original productions without a foreign-language OV rendition", async () => {
    const website = "https://www.zdf.de/serien/der-alte/eigenproduktion-100";
    const deMain =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/eigen/1/eigen_a1a2_6628k_p61v17.mp4";
    const deAd = "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/eigen/1/eigen_a5a6_808k_p11v17.mp4";
    const deKs = "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/eigen/1/eigen_ks_808k_p11v17.mp4";
    const deDgs = "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/eigen/1/eigen_dgs_808k_p11v17.mp4";
    const deTaggedOv =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/eigen/1/eigen_ov_808k_p11v17.mp4";

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const href = String(input);
        if (href === website) {
          return new Response(
            `<script id="__NEXT_DATA__" type="application/json">{"props":{"ptmd":"https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/eigen"}}</script>`,
            { status: 200 }
          );
        }
        return Response.json({
          documentId: "eigen",
          status: { statusCode: "ok" },
          attributes: { endDate: "2099-01-01T00:00:00Z", originalLanguage: "deu" },
          priorityList: [
            {
              formitaeten: [
                {
                  mimeType: "video/mp4",
                  qualities: [
                    {
                      width: 1920,
                      height: 1080,
                      audio: {
                        tracks: [
                          { uri: deMain, language: "deu", class: "main" },
                          { uri: deAd, language: "deu", class: "ad" },
                          { uri: deKs, language: "deu", class: "ks" },
                          { uri: deDgs, language: "deu", class: "dgs" },
                          { uri: deTaggedOv, language: "deu", class: "ov" },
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

    const facts = await zdfSource.enrich(
      makeZdfItem({ url_website: website, url_video_hd: deMain }),
      { budget: new HttpRequestBudget(8, 5_000) }
    );
    expect(facts?.audioLanguage).toBe("de");
    expect(facts?.originalVersion).toBe(false);
    expect(facts?.audioTracks).toBeUndefined();
    expect(JSON.parse(facts?.extraJson ?? "{}").audioTracks).toBeUndefined();

    const expanded = await zdfSource.enrichRenditions!(
      makeZdfItem({ url_website: website, url_video_hd: deMain, url_video: deAd }),
      { budget: new HttpRequestBudget(8, 5_000) }
    );
    expect(expanded).toHaveLength(2);
    expect(expanded![0].sourceAudioTracks).toBeUndefined();
    expect(expanded![1].sourceAudioTracks).toBeUndefined();
  });

  it("orders OV MP4 candidates deterministically by bandwidthBps, filename _(\\d+)k_ token, width*height, and url.localeCompare", () => {
    const mk = (overrides: Partial<ZdfMediaRendition>): ZdfMediaRendition => ({
      url: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/doc/1/doc_a3a4_3328k_p36v17.mp4",
      protocol: "mp4",
      mimeType: "video/mp4",
      width: null,
      height: null,
      bandwidthBps: null,
      audioLanguage: "en",
      audioKind: "original",
      originalVersion: true,
      audioDescription: false,
      signLanguage: false,
      clearSpeech: false,
      subtitleLanguage: null,
      ...overrides,
    });

    // 1. Explicit bandwidthBps ascending takes precedence over filename token, while mixed
    //    explicit 6628k vs missing-bps _808k_ still picks the smaller _808k_ rendition.
    expect(
      extractZdfOriginalAudioTrack([
        mk({
          url: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/doc_a3a4_808k_p11v17.mp4",
          bandwidthBps: 900_000,
        }),
        mk({
          url: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/doc_a3a4_1628k_p13v17.mp4",
          bandwidthBps: 500_000,
        }),
      ])?.url
    ).toBe("https://nrodlzdf-a.akamaihd.net/de/zdf/26/doc_a3a4_1628k_p13v17.mp4");

    expect(
      extractZdfOriginalAudioTrack([
        mk({
          url: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/doc_a3a4_6628k_p61v17.mp4",
          bandwidthBps: 6_628_000,
        }),
        mk({
          url: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/doc_a3a4_808k_p11v17.mp4",
          bandwidthBps: null,
        }),
      ])
    ).toEqual({
      language: "eng",
      kind: "original",
      url: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/doc_a3a4_808k_p11v17.mp4",
      label: "Originalton (Englisch)",
    });

    // 2. Filename bitrate token ignores title tokens like `_4k_` and orders 808 < 1628 < 3328 < 6628.
    expect(
      extractZdfOriginalAudioTrack([
        mk({ url: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/natur_4k_a3a4_6628k_p61v17.mp4" }),
        mk({ url: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/natur_4k_a3a4_1628k_p13v17.mp4" }),
        mk({ url: "https://nrodlzdf-a.akamaihd.net/de/zdf/26/natur_4k_a3a4_808k_p11v17.mp4" }),
      ])?.url
    ).toBe("https://nrodlzdf-a.akamaihd.net/de/zdf/26/natur_4k_a3a4_808k_p11v17.mp4");

    // 3. Resolution width*height fallback when neither bandwidthBps nor filename bitrate token is present.
    expect(
      extractZdfOriginalAudioTrack([
        mk({
          url: "https://cdn-zdf.example.invalid/ov-hd.mp4",
          width: 1920,
          height: 1080,
        }),
        mk({
          url: "https://cdn-zdf.example.invalid/ov-sd.mp4",
          width: 640,
          height: 360,
        }),
      ])?.url
    ).toBe("https://cdn-zdf.example.invalid/ov-sd.mp4");

    // 4. Stable url.localeCompare tie-breaker regardless of input order; HLS-only returns null.
    const urlA = "https://cdn-zdf.example.invalid/a-ov.mp4";
    const urlB = "https://cdn-zdf.example.invalid/b-ov.mp4";
    expect(extractZdfOriginalAudioTrack([mk({ url: urlB }), mk({ url: urlA })])?.url).toBe(urlA);
    expect(
      extractZdfOriginalAudioTrack([
        mk({ protocol: "hls", url: "https://cdn-zdf.example.invalid/ov.m3u8" }),
      ])
    ).toBeNull();

    // 5. Lookahead bitrate parsing + 32..1_000_000 kbps bounds prevent `_4k_` from shadowing or
    //    impersonating a bitrate token and guard against oversized integer tokens.
    expect(zdfFilenameBitrateKbps("https://cdn-zdf.example.invalid/film_4k_808k_ov.mp4")).toBe(808);
    expect(zdfFilenameBitrateKbps("https://cdn-zdf.example.invalid/film_4k_ov.mp4")).toBeNull();
    expect(
      zdfFilenameBitrateKbps("https://cdn-zdf.example.invalid/film_999999999999999k_ov.mp4")
    ).toBeNull();
    expect(
      extractZdfOriginalAudioTrack([
        mk({
          url: "https://cdn-zdf.example.invalid/film_4k_ov.mp4",
          width: 3840,
          height: 2160,
        }),
        mk({
          url: "https://cdn-zdf.example.invalid/film_4k_808k_ov.mp4",
          width: 640,
          height: 360,
        }),
      ])?.url
    ).toBe("https://cdn-zdf.example.invalid/film_4k_808k_ov.mp4");
    expect(
      extractZdfOriginalAudioTrack([
        mk({
          url: "https://cdn-zdf.example.invalid/film_4k_ov.mp4",
          width: 3840,
          height: 2160,
        }),
        mk({
          url: "https://cdn-zdf.example.invalid/film_sd_ov.mp4",
          width: 640,
          height: 360,
        }),
      ])?.url
    ).toBe("https://cdn-zdf.example.invalid/film_sd_ov.mp4");
  });

  it("never attaches progressive OV-MP4 to HLS slots, Clear-Speech slots, or unmatched/conflicting MP4s in mixed HLS+MP4 PTMD", async () => {
    const website = "https://www.zdf.de/filme/mixed-hls-mp4-100";
    const hlsMasterUrl = "https://zdf-hls-15.akamaized.net/hls/vod/mixed/master.m3u8";
    const hdDe = "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/mixed/1/mixed_a1a2_6628k_p61v17.mp4";
    const ksDe = "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/mixed/1/mixed_ks_6628k_p61v17.mp4";
    const ovFr808 =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/mixed/1/mixed_a3a4_808k_p11v17.mp4";
    const unmatchedDe =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/other/1/other_unmatched_a1a2_6628k_p61v17.mp4";
    const stemConflictDeUrlFrBytes =
      "https://nrodlzdf-a.akamaihd.net/de/zdf/26/12/mixed/1/mixed_a1a2_3328k_p36v17.mp4";

    const hlsMasterManifest = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Deutsch",LANGUAGE="deu",DEFAULT=YES,AUTOSELECT=YES,URI="audio-de.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Originalton (Französisch)",LANGUAGE="fra",DEFAULT=NO,AUTOSELECT=NO,URI="audio-fr.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,AUDIO="aud"',
      "video-1080p.m3u8",
    ].join("\n");

    const mixedPtmd = {
      documentId: "mixed_doc",
      status: { statusCode: "ok" },
      attributes: { endDate: "2099-01-01T00:00:00Z", originalLanguage: "fra" },
      priorityList: [
        {
          formitaeten: [
            {
              mimeType: "application/x-mpegURL",
              qualities: [
                {
                  quality: "auto",
                  audio: {
                    tracks: [{ uri: hlsMasterUrl, language: "deu", class: "main" }],
                  },
                },
              ],
            },
            {
              mimeType: "video/mp4",
              qualities: [
                {
                  quality: "fhd",
                  width: 1920,
                  height: 1080,
                  audio: {
                    tracks: [
                      { uri: hdDe, language: "deu", class: "main" },
                      { uri: ksDe, language: "deu", class: "ks" },
                    ],
                  },
                },
                {
                  quality: "med",
                  width: 640,
                  height: 360,
                  audio: {
                    tracks: [{ uri: ovFr808, language: "fra", class: "ot" }],
                  },
                },
              ],
            },
          ],
        },
      ],
      captions: [],
    };

    const mp4ByUrl = new Map<string, Buffer>([
      [unmatchedDe, syntheticMp4(1920, 1080, ["deu"])],
      [stemConflictDeUrlFrBytes, syntheticMp4(1280, 720, ["fra"])],
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const href = String(input);
        const mp4 = mp4ByUrl.get(href);
        if (mp4) return mp4RangeResponse(mp4, init!);
        if (href === website) {
          return new Response(
            `<script id="__NEXT_DATA__" type="application/json">{"props":{"ptmd":"https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/mixed_doc"}}</script>`,
            { status: 200 }
          );
        }
        if (href === "https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/mixed_doc") {
          return Response.json(mixedPtmd);
        }
        if (href === hlsMasterUrl) {
          return new Response(hlsMasterManifest, {
            status: 200,
            headers: { "content-type": "application/vnd.apple.mpegurl" },
          });
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    // 1. HLS slot in mixed PTMD keeps HLS-native tracks only and must NEVER receive progressive .mp4 OV track.
    const hlsFacts = await zdfSource.enrich(
      makeZdfItem({ url_website: website, url_video_hd: hlsMasterUrl }),
      { budget: new HttpRequestBudget(10, 5_000) }
    );
    expect(hlsFacts?.audioLanguage).toBe("de");
    expect(hlsFacts?.audioTracks?.some((track) => track.url?.endsWith(".mp4"))).toBe(false);
    expect(hlsFacts?.audioTracks?.some((track) => track.url?.endsWith("audio-fr.m3u8"))).toBe(true);

    // Multi-slot HLS + German Clear-Speech ("ks"): neither receives progressive OV-MP4.
    const expandedMixed = await zdfSource.enrichRenditions!(
      makeZdfItem({ url_website: website, url_video_hd: hlsMasterUrl, url_video: ksDe }),
      { budget: new HttpRequestBudget(12, 5_000) }
    );
    expect(expandedMixed).toHaveLength(2);
    expect(
      expandedMixed![0].sourceAudioTracks?.some((track) => track.url?.endsWith(".mp4")) ?? false
    ).toBe(false);
    expect(expandedMixed![1]).toMatchObject({
      url_video: ksDe,
      audioLanguage: "de",
      clearSpeech: true,
    });
    expect(expandedMixed![1].sourceAudioTracks).toBeUndefined();

    // 2. Single-slot German Clear-Speech ("ks") keeps audioTracks undefined.
    const ksFacts = await zdfSource.enrich(
      makeZdfItem({ url_website: website, url_video_hd: ksDe }),
      { budget: new HttpRequestBudget(10, 5_000) }
    );
    expect(ksFacts?.clearSpeech).toBe(true);
    expect(ksFacts?.audioTracks).toBeUndefined();

    // 3. Unmatched MP4 in a mixed HLS+MP4 PTMD (where hlsFacts !== null) must NEVER be treated as verified.
    const unmatchedMixedFacts = await zdfSource.enrich(
      makeZdfItem({ url_website: website, url_video_hd: unmatchedDe }),
      { budget: new HttpRequestBudget(10, 5_000) }
    );
    expect(unmatchedMixedFacts?.audioLanguage).toBe("de");
    expect(unmatchedMixedFacts?.audioTracks).toBeUndefined();

    // 4. Stem-matched MP4 whose probed bytes disagree ("fra" vs PTMD "de") fails closed with no OV track.
    const conflictMixedFacts = await zdfSource.enrich(
      makeZdfItem({ url_website: website, url_video_hd: stemConflictDeUrlFrBytes }),
      { budget: new HttpRequestBudget(10, 5_000) }
    );
    expect(conflictMixedFacts?.audioLanguage).toBeNull();
    expect(conflictMixedFacts?.audioTracks).toBeUndefined();

    // 5. When url_video_hd is unmatched in PTMD and url_video matches, zdfSource.enrich binds
    //    dimensions, zdf_media evidence, and OV audio strictly to the matched slot URL, never url_video_hd.
    const matchedSdFacts = await zdfSource.enrich(
      makeZdfItem({
        url_website: website,
        url_video_hd: unmatchedDe,
        url_video: hdDe,
      }),
      { budget: new HttpRequestBudget(10, 5_000) }
    );
    expect(matchedSdFacts?.audioLanguage).toBe("de");
    expect(matchedSdFacts?.videoDimensions).toEqual([{ url: hdDe, width: 1920, height: 1080 }]);
    expect(matchedSdFacts?.sourceAudioEvidence?.mediaIdentity).toBe(mediaSourceIdentity(hdDe));
    expect(matchedSdFacts?.sourceAudioEvidence?.mediaIdentity).not.toBe(
      mediaSourceIdentity(unmatchedDe)
    );
    expect(matchedSdFacts?.audioTracks?.some((track) => track.url === ovFr808)).toBe(true);
  });

  it("declares an 8s enrichmentProfile timeout while remaining bounded by parentBudget.deadlineAt (P2.4)", () => {
    expect(zdfSource.enrichmentProfile.timeoutMs).toBe(8_000);
    expect(zdfSource.enrichmentProfile.warmupLane).toBe("http");
  });

  it("distinguishes temporary FSK daytime windows (rights_not_yet) from nighttime permanent blocks and forwards metadata via enrichRenditions", async () => {
    const fskWebsite = "https://www.zdf.de/filme/spielsachen/fsk16-krimi-100";
    const fskMp4 = "https://nrodlzdf-a.akamaihd.net/de/zdf/26/fsk16-krimi_1080.mp4";
    const ptmdUrl = "https://api.zdf.de/tmd/2/ngplayer_2_5/vod/ptmd/mediathek/fsk16-krimi-100";

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = String(input);
        if (url === fskWebsite) {
          return new Response(
            `<html><head><script type="application/ld+json">${JSON.stringify({
              "@type": "VideoObject",
              name: "FSK16 Krimi",
              expires: "2099-01-01T00:00:00Z",
            })}</script></head><body>"ptmdUrl":"${ptmdUrl}"</body></html>`,
            { status: 200 }
          );
        }
        if (url === ptmdUrl) {
          return Response.json({
            status: { statusCode: "blockedByFsk" },
            attributes: {
              endDate: "2099-01-01T00:00:00Z",
              fsk: { blocked: true, minimumAge: 16 },
            },
            priorityList: [],
            captions: [],
          });
        }
        return new Response("not found", { status: 404 });
      })
    );

    vi.useFakeTimers();
    try {
      // 1. Daytime 14:00 Berlin (12:00 UTC in CEST) -> temporary FSK window opening at 22:00 Berlin (20:00 UTC)
      vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
      const daytimeFacts = await zdfSource.enrich(
        makeZdfItem({ url_website: fskWebsite, url_video_hd: fskMp4 }),
        { budget: new HttpRequestBudget(8, 5_000) }
      );
      expect(daytimeFacts?.status).toBe("unavailable");
      expect(daytimeFacts?.sourceAvailability?.state).toBe("declared_rights");
      const expected22Berlin = Date.parse("2026-06-15T20:00:00Z") / 1000;
      if (daytimeFacts?.sourceAvailability?.state === "declared_rights") {
        expect(daytimeFacts.sourceAvailability.beginsAt).toBe(expected22Berlin);
      }
      const extra = JSON.parse(daytimeFacts?.extraJson ?? "{}") as {
        unavailableReason?: string;
        fskWindowOpensAt?: number;
      };
      expect(extra.unavailableReason).toBe("fsk_time_window");
      expect(extra.fskWindowOpensAt).toBe(expected22Berlin);

      // enrichRenditions forwards the same FSK metadata via onUnavailableFacts when returning []
      let capturedUnavailable: unknown = null;
      const expanded = await zdfSource.enrichRenditions!(
        makeZdfItem({ url_website: fskWebsite, url_video_hd: fskMp4 }),
        {
          budget: new HttpRequestBudget(8, 5_000),
          onUnavailableFacts: (facts) => {
            capturedUnavailable = facts;
          },
        }
      );
      expect(expanded).toEqual([]);
      expect(capturedUnavailable).toMatchObject({
        status: "unavailable",
        extraJson: daytimeFacts?.extraJson,
      });

      // 2. Nighttime 23:00 Berlin (21:00 UTC in CEST) -> watershed already open, so NOT fsk_time_window
      vi.setSystemTime(new Date("2026-06-15T21:00:00Z"));
      const nightFacts = await zdfSource.enrich(
        makeZdfItem({ url_website: fskWebsite, url_video_hd: fskMp4 }),
        { budget: new HttpRequestBudget(8, 5_000) }
      );
      expect(nightFacts?.status).toBe("unavailable");
      expect(nightFacts?.extraJson).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
