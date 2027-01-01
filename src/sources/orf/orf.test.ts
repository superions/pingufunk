import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import { classifyLanguageEdition, selectLanguageVariants } from "@/lib/language-editions";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { applyLanguageEdition } from "@/matching/release-title";
import type { ApiResultItem } from "@/types";
import { mp4RangeResponse, syntheticMp4 } from "../../../tests/fixtures/mp4";
import { extractOrfPageFacts, isAllowedOrfWebsiteUrl, orfSource } from "./index";

const settingsState: Record<string, string | null> = {
  "provider.orf.enabled": "true",
};

vi.mock("@/lib/settings", () => ({
  getSetting: async (key: string) => settingsState[key] ?? null,
  getCredentialSetting: async (key: string) => settingsState[key] ?? null,
}));

const ORF_WEBSITE = "https://on.orf.at/video/14280001/universum-alpen";
const ORF_HLS_URL = "https://cdn-orf.example.invalid/orf/master.m3u8";
const ORF_SUB_URL = "https://cdn-orf.example.invalid/orf/subtitles-de.ttml";

const ORF_HLS_MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Deutsch (HoH)",LANGUAGE="de",CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog",URI="https://cdn-orf.example.invalid/orf/sub-de.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=6100000,AVERAGE-BANDWIDTH=5200000,RESOLUTION=1920x1080,SUBTITLES="subs"
https://cdn-orf.example.invalid/orf/v1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2900000,RESOLUTION=1280x720,SUBTITLES="subs"
https://cdn-orf.example.invalid/orf/v720.m3u8
`;

function makeOrfItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "ORF",
    topic: "Universum",
    title: "Universum - Die Alpen",
    description: "",
    duration: 2700,
    size: 0,
    filmlisteTimestamp: 1_700_000_000,
    url_website: ORF_WEBSITE,
    url_video_hd: ORF_HLS_URL,
    url_video: "",
    url_video_low: "",
    url_subtitle: ORF_SUB_URL,
    ...overrides,
  };
}

beforeEach(() => {
  settingsState["provider.orf.enabled"] = "true";
  setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
});

afterEach(() => {
  setHostLookupImplementationForTests(null);
  vi.unstubAllGlobals();
});

describe("ORF ON source module & (ÖGS) sign-language detection (F1.3)", () => {
  it("detects Unicode (ÖGS)/OEGS/DGS/österreichische Gebärdensprache, filters under default policy, and strips in applyLanguageEdition", () => {
    const oegsItem = makeOrfItem({
      title: "ZIB 1 (ÖGS)",
      url_video_hd: "https://cdn.invalid/oegs.m3u8",
    });
    const stdItem = makeOrfItem({ title: "ZIB 1", url_video_hd: "https://cdn.invalid/std.m3u8" });
    const austrianPhraseItem = makeOrfItem({
      title: "Landkrimi - Österreichische Gebärdensprache",
    });

    expect(classifyLanguageEdition(oegsItem).signLanguage).toBe(true);
    expect(classifyLanguageEdition(austrianPhraseItem).signLanguage).toBe(true);
    expect(classifyLanguageEdition(stdItem).signLanguage).toBe(false);

    // Standard LanguagePolicy excludes ÖGS variants automatically
    const selected = selectLanguageVariants([oegsItem, stdItem], DEFAULT_LANGUAGE_POLICY);
    expect(selected.map((i) => i.title)).toEqual(["ZIB 1"]);

    // applyLanguageEdition strips (ÖGS) / OEGS / DGS cleanly without dangling parens
    const formatted = applyLanguageEdition("ZIB.1.(ÖGS).1080p.WEB.h264-MEDiATHEK", {
      ...oegsItem,
      audioLanguage: "de",
    });
    expect(formatted).not.toMatch(/ÖGS|OEGS/i);
    expect(formatted).toContain(".GERMAN.SIGN.1080p.");

    const formattedUnknownAudio = applyLanguageEdition(
      "ZIB.1.(ÖGS).1080p.WEB.h264-MEDiATHEK",
      oegsItem
    );
    expect(formattedUnknownAudio).toBe("ZIB.1.1080p.WEB.h264-MEDiATHEK");

    const formattedOegs = applyLanguageEdition("ZIB.1.OeGS.720p.WEB.h264-MEDiATHEK", stdItem);
    expect(formattedOegs).toBe("ZIB.1.720p.WEB.h264-MEDiATHEK");

    // Bracketed [ÖGS] and {ÖGS} must not leave dangling brackets
    expect(applyLanguageEdition("ZIB.1.[ÖGS].720p.WEB.h264-MEDiATHEK", stdItem)).toBe(
      "ZIB.1.720p.WEB.h264-MEDiATHEK"
    );
    expect(applyLanguageEdition("ZIB.1.{DGS}.720p.WEB.h264-MEDiATHEK", stdItem)).toBe(
      "ZIB.1.720p.WEB.h264-MEDiATHEK"
    );
  });

  it("enforces strict on.orf.at SSRF boundaries and returns null with zero fetches when disabled", async () => {
    expect(isAllowedOrfWebsiteUrl(ORF_WEBSITE)).toBe(true);
    expect(isAllowedOrfWebsiteUrl("http://on.orf.at/video/123")).toBe(false);
    expect(isAllowedOrfWebsiteUrl("https://on.orf.at:8443/video/123")).toBe(false);
    expect(isAllowedOrfWebsiteUrl("https://user:pass@on.orf.at/video/123")).toBe(false);
    expect(isAllowedOrfWebsiteUrl("https://on.orf.at.evil.invalid/video/123")).toBe(false);
    expect(isAllowedOrfWebsiteUrl("https://on.orf.at/live")).toBe(false);

    settingsState["provider.orf.enabled"] = "false";
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetchMock);
    expect(await orfSource.enrich(makeOrfItem(), { budget: new HttpRequestBudget() })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await orfSource.getStatus!()).toEqual({ enabled: false, healthy: true });
  });

  it("enriches ORF HLS items via public JSON-LD + HLS manifest + direct Filmliste subtitle", async () => {
    const html = `<html><head><script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "VideoObject",
      name: "Universum - Die Alpen",
      expires: "2099-09-01T12:00:00+02:00",
    })}</script></head><body>ok</body></html>`;

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        expect(init?.redirect).toBe("error");
        const href = String(input);
        if (href === ORF_WEBSITE) return new Response(html, { status: 200 });
        if (href === ORF_HLS_URL) return new Response(ORF_HLS_MASTER, { status: 200 });
        return new Response("not found", { status: 404 });
      })
    );

    const facts = await orfSource.enrich(makeOrfItem(), {
      budget: new HttpRequestBudget(6, 5_000),
    });
    expect(facts).toMatchObject({
      sourceModule: "orf",
      audioLanguage: "de",
      width: 1920,
      height: 1080,
      subtitleLanguage: "de",
      subtitleLanguages: ["de"],
      subtitleTracks: [
        { url: ORF_SUB_URL, language: "deu", format: "ttml", hearingImpaired: true },
      ],
      status: "ok",
    });
    expect(facts?.availableUntil?.toISOString()).toBe("2099-09-01T10:00:00.000Z");
    const extra = JSON.parse(facts?.extraJson ?? "{}") as { bandwidthBps?: number };
    expect(extra.bandwidthBps).toBe(5_200_000);

    const resolved = await orfSource.resolveStream!(ORF_HLS_URL, {
      budget: new HttpRequestBudget(4, 5_000),
      maxHeight: 720,
    });
    expect(resolved).toMatchObject({
      videoUrl: "https://cdn-orf.example.invalid/orf/v720.m3u8",
      width: 1280,
      height: 720,
    });

    // Hash-encoded quality hint (#rundfunkarr-height=720) strips hash before fetch; arbitrary #evil is rejected.
    const resolvedByHash = await orfSource.resolveStream!(`${ORF_HLS_URL}#rundfunkarr-height=720`, {
      budget: new HttpRequestBudget(4, 5_000),
    });
    expect(resolvedByHash).toMatchObject({
      videoUrl: "https://cdn-orf.example.invalid/orf/v720.m3u8",
      height: 720,
    });
    expect(
      await orfSource.resolveStream!(`${ORF_HLS_URL}#evil`, {
        budget: new HttpRequestBudget(4, 5_000),
      })
    ).toBeNull();
  });

  it("marks DRM-protected pages and HTTP 403 geoblocked streams as fail-closed unavailable", async () => {
    // 1. DRM-protected page
    expect(extractOrfPageFacts(`{"is_drm_protected":true}`).drmProtected).toBe(true);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(
        async () =>
          new Response(`<html><body>{"is_drm_protected":true}</body></html>`, { status: 200 })
      )
    );
    const drmFacts = await orfSource.enrich(makeOrfItem(), {
      budget: new HttpRequestBudget(4, 5_000),
    });
    expect(drmFacts).toMatchObject({ sourceModule: "orf", status: "unavailable" });

    // 2. HTTP 403 on HLS stream (AT geoblock)
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        if (String(input) === ORF_WEBSITE) return new Response("<html></html>", { status: 200 });
        return new Response("Forbidden", { status: 403 });
      })
    );
    const geoFacts = await orfSource.enrich(makeOrfItem(), {
      budget: new HttpRequestBudget(4, 5_000),
    });
    expect(geoFacts).toMatchObject({ sourceModule: "orf", status: "unavailable" });
  });

  it("degrades gracefully when on.orf.at HTML fails or exceeds the 2 MiB budget", async () => {
    const oversizedHtml = "x".repeat(2 * 1024 * 1024 + 128);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        if (String(input) === ORF_WEBSITE) return new Response(oversizedHtml, { status: 200 });
        if (String(input) === ORF_HLS_URL) return new Response(ORF_HLS_MASTER, { status: 200 });
        return new Response("not found", { status: 404 });
      })
    );

    const facts = await orfSource.enrich(makeOrfItem(), {
      budget: new HttpRequestBudget(6, 5_000),
    });
    expect(facts).toMatchObject({
      sourceModule: "orf",
      width: 1920,
      height: 1080,
      availableUntil: null,
      status: "ok",
    });
  });

  it("blocks private/loopback ORF media URLs and preserves non-German OV language in resolveStream", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const target = String(input);
      if (target === "https://cdn-orf.example.invalid/orf/ov.m3u8") {
        return new Response(
          `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="https://cdn-orf.example.invalid/orf/audio-en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1280x720,AUDIO="aud"
https://cdn-orf.example.invalid/orf/v720.m3u8
`,
          { status: 200 }
        );
      }
      throw new Error(`Unexpected SSRF fetch to ${target}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(
      await orfSource.resolveStream!("https://127.0.0.1/orf/master.m3u8", {
        budget: new HttpRequestBudget(4, 5_000),
      })
    ).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    const ovResolved = await orfSource.resolveStream!(
      "https://cdn-orf.example.invalid/orf/ov.m3u8",
      { budget: new HttpRequestBudget(4, 5_000) }
    );
    expect(ovResolved).toMatchObject({
      videoUrl: "https://cdn-orf.example.invalid/orf/v720.m3u8",
      audioUrl: "https://cdn-orf.example.invalid/orf/audio-en.m3u8",
      language: "en",
      originalVersion: true,
    });
  });

  it("scopes is_drm_protected strictly to the current video ID, resolves ORF dual-audio HLS, and probes progressive MP4s", async () => {
    // Unrelated teaser with is_drm_protected:true (different video ID) must NOT mark target video DRM-protected
    const teaserPage = `<html><head><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
      {
        props: {
          pageProps: {
            video: { id: 14280001, is_drm_protected: false },
            relatedTeasers: [{ id: 99999999, is_drm_protected: true }],
          },
        },
      }
    )}</script></head></html>`;
    expect(extractOrfPageFacts(teaserPage, ORF_WEBSITE).drmProtected).toBe(false);

    // Same video ID with is_drm_protected:true DOES mark drmProtected: true
    const drmPage = `<html><head><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
      {
        props: {
          pageProps: {
            video: { id: 14280001, is_drm_protected: true },
          },
        },
      }
    )}</script></head></html>`;
    expect(extractOrfPageFacts(drmPage, ORF_WEBSITE).drmProtected).toBe(true);

    // ORF bilingual HLS exposes secondaryAudio in resolveStream
    const dualOrfHls = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Deutsch",LANGUAGE="de",DEFAULT=YES,URI="https://cdn-orf.example.invalid/orf/de.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Originalton",LANGUAGE="en",DEFAULT=NO,URI="https://cdn-orf.example.invalid/orf/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,AUDIO="aud"
https://cdn-orf.example.invalid/orf/v1080.m3u8
`;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => new Response(dualOrfHls, { status: 200 }))
    );
    const resolvedDual = await orfSource.resolveStream!(
      "https://cdn-orf.example.invalid/orf/dual.m3u8",
      { budget: new HttpRequestBudget(4, 5_000) }
    );
    expect(resolvedDual).toMatchObject({
      videoUrl: "https://cdn-orf.example.invalid/orf/v1080.m3u8",
      audioUrl: "https://cdn-orf.example.invalid/orf/de.m3u8",
      language: "de",
      secondaryAudio: {
        url: "https://cdn-orf.example.invalid/orf/en.m3u8",
        language: "eng",
        title: "Originalton",
      },
    });

    // Nested generic numeric `id: 1` inside target video MUST NOT overwrite target video ID (P1.3)
    const nestedSourceDrmPage = `<html><head><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
      {
        props: {
          pageProps: {
            video: {
              id: 14280001,
              sources: [{ id: 1, is_drm_protected: true }],
            },
          },
        },
      }
    )}</script></head></html>`;
    expect(extractOrfPageFacts(nestedSourceDrmPage, ORF_WEBSITE).drmProtected).toBe(true);

    // Unrelated DRM teaser in __NEXT_DATA__ must NOT suppress residual inline script DRM flag (P1.3)
    const residualInlineDrmPage = `<html><head><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(
      {
        props: {
          pageProps: {
            relatedTeasers: [{ id: 99999999, is_drm_protected: true }],
          },
        },
      }
    )}</script></head><body><script>window.__PLAYER__={"id":14280001,"is_drm_protected":true};</script></body></html>`;
    expect(extractOrfPageFacts(residualInlineDrmPage, ORF_WEBSITE).drmProtected).toBe(true);

    // DNS rebinding to loopback on inspectOrfHls / resolveStream fails closed before fetch (P1.4)
    const rebindFetch = vi.fn<typeof globalThis.fetch>(() => {
      throw new Error("fetch must not run after DNS rebinding to loopback");
    });
    vi.stubGlobal("fetch", rebindFetch);
    setHostLookupImplementationForTests(async () => [{ address: "127.0.0.1", family: 4 }]);
    await expect(
      orfSource.resolveStream!("https://cdn-orf.example.invalid/orf/dual.m3u8", {
        budget: new HttpRequestBudget(4, 5_000),
      })
    ).rejects.toThrow(/Blocked private or loopback target/);
    expect(rebindFetch).not.toHaveBeenCalled();
    setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);

    // ORF progressive MP4 enrichment probes ISO-BMFF headers for audio language and dimensions
    const mp4Bytes = syntheticMp4(1280, 720, ["eng"]);
    const orfMp4Url = "https://cdn-orf.example.invalid/orf/universum-720.mp4";
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const href = String(input);
        if (href === ORF_WEBSITE) return new Response("<html></html>", { status: 200 });
        if (href === orfMp4Url) return mp4RangeResponse(mp4Bytes, init ?? {});
        return new Response("not found", { status: 404 });
      })
    );
    // Non-probeable HTTP urls[0] + probeable HTTPS urls[1]: dimensions bind to probed mp4Url, non-DE sets originalVersion: true
    const mp4Facts = await orfSource.enrich(
      makeOrfItem({
        url_video_hd: "http://legacy-orf.example.invalid/insecure.mp4",
        url_video: orfMp4Url,
        url_video_low: "",
      }),
      { budget: new HttpRequestBudget(6, 5_000) }
    );
    expect(mp4Facts).toMatchObject({
      sourceModule: "orf",
      audioLanguage: "en",
      originalVersion: true,
      width: 1280,
      height: 720,
      videoDimensions: [{ url: orfMp4Url, width: 1280, height: 720 }],
      status: "ok",
    });
  });
});
