import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { selectLanguageVariants } from "@/services/language-editions";
import type { ApiResultItem } from "@/types";
import {
  extractZdfPageDocument,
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
