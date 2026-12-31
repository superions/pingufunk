import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import type { ApiResultItem } from "@/types";
import { fetchPublicSrfComposition, getMediaComposition, isAllowedPublicSrfUrl } from "./client";
import { isSrfEnabled, searchSrfItems, srfSource, srfUrnFromWebsite } from "./index";

const settingsState: Record<string, string | null> = {
  "provider.srf.enabled": "true",
  "api.srgssr.consumerKey": null,
  "api.srgssr.consumerSecret": null,
};

vi.mock("@/lib/settings", () => ({
  getSetting: async (key: string) => settingsState[key] ?? null,
  getCredentialSetting: async (key: string) => settingsState[key] ?? null,
  getMinDurationSeconds: async () => 120,
}));

function makeSrfItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "SRF",
    topic: "Tagesschau",
    title: "Tagesschau Hauptausgabe",
    description: "",
    duration: 1500,
    size: 0,
    filmlisteTimestamp: 1_700_000_000,
    url_website:
      "https://www.srf.ch/play/tv/tagesschau/video/hauptausgabe?urn=urn:srf:video:11111111-2222-3333-4444-555555555555",
    url_video_hd: "https://cdn-srf.example.invalid/srf/master.m3u8",
    url_video: "",
    url_video_low: "",
    ...overrides,
  };
}

const VALID_URN = "urn:srf:video:11111111-2222-3333-4444-555555555555";
const HLS_MASTER_URL = "https://cdn-srf.example.invalid/srf/master.m3u8";
const SUB_VTT_URL = "https://cdn-srf.example.invalid/srf/sub-de.vtt";
const SUB_TTML_URL = "https://cdn-srf.example.invalid/srf/sub-fr.ttml";
const SUB_HLS_URL = "https://cdn-srf.example.invalid/srf/sub-de.m3u8";

const HLS_MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Deutsch (HoH)",LANGUAGE="de",CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound",URI="https://cdn-srf.example.invalid/srf/sub-de.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Français",LANGUAGE="fr",URI="https://cdn-srf.example.invalid/srf/sub-fr.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=6400000,AVERAGE-BANDWIDTH=5800000,RESOLUTION=1920x1080,SUBTITLES="subs"
https://cdn-srf.example.invalid/srf/video-1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,SUBTITLES="subs"
https://cdn-srf.example.invalid/srf/video-720.m3u8
`;

beforeEach(() => {
  settingsState["provider.srf.enabled"] = "true";
  settingsState["api.srgssr.consumerKey"] = null;
  settingsState["api.srgssr.consumerSecret"] = null;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("SRF public il.srgssr.ch enrichment and stream resolution (F1.2)", () => {
  it("parses ?urn=urn:srf:video:<id> strictly from www.srf.ch/play/tv/ and rejects unsafe URLs", () => {
    expect(
      srfUrnFromWebsite(
        `https://www.srf.ch/play/tv/dok/video/test?urn=${VALID_URN}&utm_source=mediathek`
      )
    ).toBe(VALID_URN);
    expect(
      srfUrnFromWebsite(
        "https://www.srf.ch/play/tv/redirect/detail/11111111-2222-3333-4444-555555555555"
      )
    ).toBe(VALID_URN);
    expect(srfUrnFromWebsite(`http://www.srf.ch/play/tv/dok?urn=${VALID_URN}`)).toBeNull();
    expect(srfUrnFromWebsite(`https://evil.invalid/play/tv/dok?urn=${VALID_URN}`)).toBeNull();
    expect(
      srfUrnFromWebsite("https://www.srf.ch/play/tv/dok?urn=urn:srf:video:../evil")
    ).toBeNull();

    expect(
      isAllowedPublicSrfUrl(
        "https://il.srgssr.ch/integrationlayer/2.0/srf/mediaComposition/video/1234.json"
      )
    ).toBe(true);
    expect(isAllowedPublicSrfUrl("http://il.srgssr.ch/test.json")).toBe(false);
    expect(isAllowedPublicSrfUrl("https://il.srgssr.ch:8443/test.json")).toBe(false);
    expect(isAllowedPublicSrfUrl("https://user:pass@il.srgssr.ch/test.json")).toBe(false);
    expect(isAllowedPublicSrfUrl("https://il.srgssr.ch.evil.invalid/test.json")).toBe(false);
  });

  it("enriches Filmliste SRF items without OAuth while keeping live search strictly gated by OAuth", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const target = String(input);
      if (target.startsWith("https://il.srgssr.ch/integrationlayer/2.0/srf/mediaComposition/")) {
        return Response.json({
          chapterUrn: VALID_URN,
          chapterList: [
            {
              urn: VALID_URN,
              title: "Tagesschau Hauptausgabe",
              validFrom: "2026-01-01T00:00:00+01:00",
              validTo: "2099-05-01T00:00:00Z",
              subtitleList: [
                { locale: "de", language: "Deutsch", format: "VTT", url: SUB_VTT_URL },
                { locale: "fr", language: "Französisch", format: "TTML", url: SUB_TTML_URL },
                // HLS subtitle playlist must never be forwarded to single-file SRT converter
                { locale: "de", language: "Deutsch", format: "HLS", url: SUB_HLS_URL },
              ],
              resourceList: [
                { url: HLS_MASTER_URL, quality: "HD", protocol: "HLS", encoding: "H264" },
              ],
            },
          ],
        });
      }
      if (target === HLS_MASTER_URL) {
        return new Response(HLS_MASTER, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Without OAuth credentials: live search remains disabled & makes zero requests
    expect(await isSrfEnabled()).toBe(false);
    expect(await searchSrfItems({ query: "Tagesschau" })).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    // Public enrichment via il.srgssr.ch works without OAuth credentials
    const item = makeSrfItem();
    const facts = await srfSource.enrich(item, { budget: new HttpRequestBudget(6, 5_000) });
    expect(facts).toMatchObject({
      sourceModule: "srf",
      audioLanguage: "de",
      width: 1920,
      height: 1080,
      subtitleLanguage: "de",
      subtitleLanguages: ["de", "fr"],
      subtitleTracks: [
        { url: SUB_VTT_URL, language: "deu", format: "vtt", hearingImpaired: true },
        { url: SUB_TTML_URL, language: "fra", format: "ttml" },
      ],
      status: "ok",
    });
    expect(facts?.availableUntil?.toISOString()).toBe("2099-05-01T00:00:00.000Z");
    expect(facts?.subtitleTracks?.some((t) => t.url.endsWith(".m3u8"))).toBe(false);
    const extra = JSON.parse(facts?.extraJson ?? "{}") as { bandwidthBps?: number };
    expect(extra.bandwidthBps).toBe(5_800_000);

    // Stream resolution inspects HLS manifest, selects best rendition + merges direct & HLS subtitle tracks
    const resolved = await srfSource.resolveStream!(`srgssr:${VALID_URN}`, {
      budget: new HttpRequestBudget(6, 5_000),
    });
    expect(resolved).toMatchObject({
      videoUrl: "https://cdn-srf.example.invalid/srf/video-1080.m3u8",
      width: 1920,
      height: 1080,
      subtitleTracks: expect.arrayContaining([
        expect.objectContaining({ url: SUB_VTT_URL, language: "deu", format: "vtt" }),
        expect.objectContaining({ url: SUB_TTML_URL, language: "fra", format: "ttml" }),
        expect.objectContaining({ url: SUB_HLS_URL, language: "deu", format: "hls" }),
      ]),
    });

    // maxHeight constraint selects 720p variant cleanly
    const resolved720 = await srfSource.resolveStream!(`srgssr:${VALID_URN}`, {
      budget: new HttpRequestBudget(6, 5_000),
      maxHeight: 720,
    });
    expect(resolved720).toMatchObject({
      videoUrl: "https://cdn-srf.example.invalid/srf/video-720.m3u8",
      width: 1280,
      height: 720,
    });

    // Status clearly reports public enrichment active + OAuth live search unconfigured
    const status = await srfSource.getStatus!();
    expect(status.enabled).toBe(true);
    expect(status.healthy).toBe(true);
    expect(status.message).toMatch(/il\.srgssr\.ch/i);
  });

  it.each(["GEOBLOCK", "LEGAL", "AGERATING_18", "AGERATING_12", "STARTDATE", "ENDDATE"])(
    "returns fail-closed unavailable on blockReason=%s and refuses resolveStream",
    async (blockReason) => {
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof globalThis.fetch>(async () =>
          Response.json({
            chapterUrn: VALID_URN,
            chapterList: [
              {
                urn: VALID_URN,
                validTo:
                  blockReason === "ENDDATE" ? "2020-01-01T00:00:00Z" : "2099-01-01T00:00:00Z",
                blockReason,
                resourceList: [{ url: HLS_MASTER_URL, quality: "HD", protocol: "HLS" }],
              },
            ],
          })
        )
      );

      const facts = await srfSource.enrich(makeSrfItem(), {
        budget: new HttpRequestBudget(4, 5_000),
      });
      expect(facts).toMatchObject({
        sourceModule: "srf",
        audioLanguage: null,
        status: "unavailable",
      });
      expect(
        await srfSource.resolveStream!(`srgssr:${VALID_URN}`, {
          budget: new HttpRequestBudget(4, 5_000),
        })
      ).toBeNull();
    }
  );

  it("returns null on HTTP 404, malformed JSON, and rejects redirect errors fail-closed", async () => {
    // 1. 404 returns null (never caches an empty ok row)
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => new Response("Not found", { status: 404 }))
    );
    expect(
      await srfSource.enrich(makeSrfItem(), { budget: new HttpRequestBudget(4, 5_000) })
    ).toBeNull();

    // 2. Malformed JSON shape returns null
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => Response.json({ unexpected: true }))
    );
    expect(await fetchPublicSrfComposition(VALID_URN, new HttpRequestBudget())).toBeNull();

    // 3. Redirect failure (redirect: "error") rejects fail-closed
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (_input, init) => {
        expect(init?.redirect).toBe("error");
        throw new TypeError("Failed to fetch: redirect not allowed");
      })
    );
    await expect(fetchPublicSrfComposition(VALID_URN, new HttpRequestBudget())).rejects.toThrow(
      /Provider request failed/i
    );
  });

  it("preserves title edition markers (AD/OV/DGS/KS) on muxed SRF HLS without stamping OV as German", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const target = String(input);
        if (target.startsWith("https://il.srgssr.ch/integrationlayer/2.0/srf/mediaComposition/")) {
          return Response.json({
            chapterUrn: VALID_URN,
            chapterList: [
              {
                urn: VALID_URN,
                validTo: "2099-05-01T00:00:00Z",
                resourceList: [{ url: HLS_MASTER_URL, quality: "HD", protocol: "HLS" }],
              },
            ],
          });
        }
        if (target === HLS_MASTER_URL) return new Response(HLS_MASTER, { status: 200 });
        return new Response("not found", { status: 404 });
      })
    );

    const adFacts = await srfSource.enrich(makeSrfItem({ title: "Tatort (Audiodeskription)" }), {
      budget: new HttpRequestBudget(6, 5_000),
    });
    expect(adFacts).toMatchObject({
      audioDescription: true,
      originalVersion: false,
      audioLanguage: "de",
      status: "ok",
    });

    const ovFacts = await srfSource.enrich(makeSrfItem({ title: "Spielfilm (Originalversion)" }), {
      budget: new HttpRequestBudget(6, 5_000),
    });
    expect(ovFacts).toMatchObject({
      originalVersion: true,
      audioDescription: false,
      audioLanguage: null,
      status: "ok",
    });

    const dgsFacts = await srfSource.enrich(
      makeSrfItem({ title: "Tagesschau (Gebärdensprache)" }),
      { budget: new HttpRequestBudget(6, 5_000) }
    );
    expect(dgsFacts).toMatchObject({
      signLanguage: true,
      status: "ok",
    });
  });

  it("blocks private/loopback SRF media & subtitle URLs and rejects arbitrary hashes in resolveStream", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const target = String(input);
      if (target.startsWith("https://il.srgssr.ch/integrationlayer/2.0/srf/mediaComposition/")) {
        return Response.json({
          chapterUrn: VALID_URN,
          chapterList: [
            {
              urn: VALID_URN,
              validTo: "2099-05-01T00:00:00Z",
              resourceList: [
                { url: "https://127.0.0.1/srf/master.m3u8", quality: "HD", protocol: "HLS" },
              ],
              subtitleList: [
                {
                  locale: "de",
                  format: "VTT",
                  url: "https://169.254.169.254/latest/meta-data.vtt",
                },
              ],
            },
          ],
        });
      }
      throw new Error(`Unexpected SSRF fetch to ${target}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const facts = await srfSource.enrich(makeSrfItem({ url_video_hd: "", url_video: "" }), {
      budget: new HttpRequestBudget(6, 5_000),
    });
    expect(facts?.status).toBe("ok");
    expect(facts?.subtitleTracks).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Arbitrary hashes are rejected while #rundfunkarr-height=720 is accepted cleanly.
    expect(
      await srfSource.resolveStream!(`srgssr:${VALID_URN}#arbitrary`, {
        budget: new HttpRequestBudget(4, 5_000),
      })
    ).toBeNull();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({
          chapterUrn: VALID_URN,
          chapterList: [
            {
              urn: VALID_URN,
              validTo: "2099-05-01T00:00:00Z",
              resourceList: [{ url: HLS_MASTER_URL, quality: "HD", protocol: "HLS" }],
            },
          ],
        })
      )
    );
    expect(
      await srfSource.resolveStream!(`srgssr:${VALID_URN}#rundfunkarr-height=720`, {
        budget: new HttpRequestBudget(4, 5_000),
      })
    ).toEqual({ videoUrl: HLS_MASTER_URL });
  });

  it("forwards AbortSignal and exhausted HttpRequestBudget in getMediaComposition without making further HTTP calls (P2.5)", async () => {
    settingsState["api.srgssr.consumerKey"] = "key";
    settingsState["api.srgssr.consumerSecret"] = "secret";
    const fetchSpy = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      if (init?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true }
        );
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    // 1. Pre-aborted signal returns null immediately without calling fetch.
    const preAborted = new AbortController();
    preAborted.abort();
    expect(await getMediaComposition(VALID_URN, { signal: preAborted.signal })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Exhausted budget returns null without issuing an HTTP attempt.
    const exhaustedBudget = new HttpRequestBudget(1, 5_000);
    exhaustedBudget.takeAttempt();
    expect(await getMediaComposition(VALID_URN, { requestBudget: exhaustedBudget })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 3. Mid-flight signal abort cancels the pending OAuth/composition fetch cleanly.
    const liveController = new AbortController();
    const pending = getMediaComposition(VALID_URN, {
      requestBudget: new HttpRequestBudget(4, 5_000),
      signal: liveController.signal,
    });
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    liveController.abort();
    expect(await pending).toBeNull();
  });

  it("wires srf proxy scope, marks DRM-only chapters unavailable, supports RTS/RSI/RTR URNs, DSGS, and audio/secondaryAudio in resolveStream (R5.1b)", async () => {
    // 1. Expanded URN parsing for RTS, RSI, RTR, and slug/id patterns
    expect(
      srfUrnFromWebsite(
        "https://www.rts.ch/play/tv/redirect/detail/11111111-2222-3333-4444-555555555555"
      )
    ).toBe("urn:rts:video:11111111-2222-3333-4444-555555555555");
    expect(
      srfUrnFromWebsite(
        "https://www.rsi.ch/play/tv/telegiornale/video/edizione?urn=urn:rsi:video:11111111-2222-3333-4444-555555555555"
      )
    ).toBe("urn:rsi:video:11111111-2222-3333-4444-555555555555");
    expect(
      srfUrnFromWebsite(
        "https://www.rtr.ch/play/tv/telesguard/video/telesguard-11111111-2222-3333-4444-555555555555"
      )
    ).toBe("urn:rtr:video:11111111-2222-3333-4444-555555555555");

    // 2. DSGS detection
    const dsgsMaster = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch (DSGS)",DEFAULT=YES,URI="https://cdn-srf.example.invalid/srf/audio-dsgs.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1280x720,AUDIO="aud"
https://cdn-srf.example.invalid/srf/v720.m3u8
`;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const href = String(input);
        if (href.includes("il.srgssr.ch")) {
          return Response.json({
            chapterUrn: VALID_URN,
            chapterList: [
              {
                urn: VALID_URN,
                validTo: "2099-05-01T00:00:00Z",
                resourceList: [{ url: HLS_MASTER_URL, quality: "HD", protocol: "HLS" }],
              },
            ],
          });
        }
        return new Response(dsgsMaster, { status: 200 });
      })
    );
    const dsgsFacts = await srfSource.enrich(makeSrfItem({ title: "Tagesschau (DSGS)" }), {
      budget: new HttpRequestBudget(6, 5_000),
    });
    expect(dsgsFacts?.signLanguage).toBe(true);

    // 3. Pure DRM chapter (`drmList.length > 0` on every resource) -> status: "unavailable" + resolveStream: null
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({
          chapterUrn: VALID_URN,
          chapterList: [
            {
              urn: VALID_URN,
              validTo: "2099-05-01T00:00:00Z",
              resourceList: [
                {
                  url: HLS_MASTER_URL,
                  quality: "HD",
                  protocol: "HLS",
                  drmList: [{ type: "FAIRPLAY" }],
                },
              ],
            },
          ],
        })
      )
    );
    const drmFacts = await srfSource.enrich(makeSrfItem(), {
      budget: new HttpRequestBudget(4, 5_000),
    });
    expect(drmFacts).toMatchObject({ sourceModule: "srf", status: "unavailable" });
    expect(JSON.parse(drmFacts?.extraJson ?? "{}")).toMatchObject({ unavailableReason: "drm" });
    expect(
      await srfSource.resolveStream!(`srgssr:${VALID_URN}`, {
        budget: new HttpRequestBudget(4, 5_000),
      })
    ).toBeNull();

    // 4. resolveStream extracts audioUrl, secondaryAudio, and subtitleTracks
    const dualAudioMaster = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch",DEFAULT=YES,URI="https://cdn-srf.example.invalid/srf/audio-de.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",URI="https://cdn-srf.example.invalid/srf/audio-en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",LANGUAGE="de",NAME="Deutsch",URI="https://cdn-srf.example.invalid/srf/sub-de.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="sub"
https://cdn-srf.example.invalid/srf/v1080.m3u8
`;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        if (String(input).includes("il.srgssr.ch")) {
          return Response.json({
            chapterUrn: VALID_URN,
            chapterList: [
              {
                urn: VALID_URN,
                validTo: "2099-05-01T00:00:00Z",
                resourceList: [{ url: HLS_MASTER_URL, quality: "HD", protocol: "HLS" }],
              },
            ],
          });
        }
        return new Response(dualAudioMaster, { status: 200 });
      })
    );
    const dualResolved = await srfSource.resolveStream!(`srgssr:${VALID_URN}`, {
      budget: new HttpRequestBudget(6, 5_000),
    });
    expect(dualResolved).toMatchObject({
      videoUrl: "https://cdn-srf.example.invalid/srf/v1080.m3u8",
      audioUrl: "https://cdn-srf.example.invalid/srf/audio-de.m3u8",
      language: "de",
      secondaryAudio: {
        url: "https://cdn-srf.example.invalid/srf/audio-en.m3u8",
        language: "eng",
        title: "English",
      },
      subtitleTracks: [
        expect.objectContaining({
          url: "https://cdn-srf.example.invalid/srf/sub-de.m3u8",
          language: "deu",
          format: "hls",
        }),
      ],
    });

    // 5. Per-sender `srf` proxy scope is actively evaluated on enrich & resolveStream (invalid proxy fails closed)
    vi.stubEnv("PINGUFUNK_PROXY_SRF_URL", "ftp://invalid-proxy.example:21");
    await expect(
      srfSource.enrich(makeSrfItem(), { budget: new HttpRequestBudget(4, 5_000) })
    ).rejects.toThrow(/proxy/i);
    await expect(
      srfSource.resolveStream!(`srgssr:${VALID_URN}`, { budget: new HttpRequestBudget(4, 5_000) })
    ).rejects.toThrow(/proxy/i);
  });

  it("covers SRG-SSR RTS/RSI/RTR business units with honest originalVersion and unit-language subtitles (R5.3a)", async () => {
    const rtsUrn = "urn:rts:video:14281234";
    const rtsHls = "https://cdn-rts.example.invalid/rts/master.m3u8";
    const rtsSub = "https://sub.rts.example.invalid/14281234.vtt";
    const muxedHls = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=4800000,RESOLUTION=1920x1080
https://cdn-rts.example.invalid/rts/v1080.m3u8`;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        const url = String(input);
        if (url.includes("/rts/mediaComposition/video/14281234.json")) {
          return new Response(
            JSON.stringify({
              chapterUrn: rtsUrn,
              chapterList: [
                {
                  urn: rtsUrn,
                  validTo: "2099-05-01T00:00:00Z",
                  subtitleList: [{ url: rtsSub, format: "VTT" }],
                  resourceList: [{ url: rtsHls, quality: "HD", protocol: "HLS" }],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(muxedHls, { status: 200 });
      })
    );

    const rtsItem = makeSrfItem({
      channel: "RTS",
      title: "Temps Présent",
      url_website: `https://www.rts.ch/play/tv/temps-present/video/test?urn=${rtsUrn}`,
      url_video_hd: rtsHls,
    });
    expect(srfSource.matches(rtsItem)).toBe(true);
    const facts = await srfSource.enrich(rtsItem, { budget: new HttpRequestBudget(6, 5_000) });
    expect(facts).toMatchObject({
      sourceModule: "srf",
      audioLanguage: "fr",
      originalVersion: true,
      width: 1920,
      height: 1080,
      subtitleLanguage: "fr",
      subtitleLanguages: ["fr"],
      subtitleTracks: [{ url: rtsSub, language: "fra", format: "vtt" }],
      status: "ok",
    });

    // RSI & RTR URLs also match cleanly via srfUrnFromWebsite.
    expect(
      srfSource.matches(
        makeSrfItem({
          channel: "RSI",
          url_website: "https://www.rsi.ch/play/tv/falo/video/test?urn=urn:rsi:video:998877",
        })
      )
    ).toBe(true);
    expect(
      srfSource.matches(
        makeSrfItem({
          channel: "RTR",
          url_website: "https://www.rtr.ch/play/tv/telesguard/video/test?urn=urn:rtr:video:554433",
        })
      )
    ).toBe(true);
  });
});
