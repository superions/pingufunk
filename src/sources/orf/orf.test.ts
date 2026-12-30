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
});

afterEach(() => {
  setHostLookupImplementationForTests(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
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

  it("scopes DRM detection to the target video, probes progressive ORF MP4s, wires `orf` proxy scope, and returns secondaryAudio & subtitleTracks in resolveStream (R5.1b)", async () => {
    setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);

    // 1. Page containing a DRM-protected sidebar teaser alongside a free target video stays available!
    const teaserDrmHtml = `<html><head>
      <script type="application/ld+json">${JSON.stringify({
        "@type": "VideoObject",
        expires: "2099-09-01T10:00:00Z",
      })}</script>
      <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            video: { id: 14280001, is_drm_protected: false },
            recommendations: [{ id: 99999999, is_drm_protected: true }],
          },
        },
      })}</script>
    </head></html>`;
    expect(extractOrfPageFacts(teaserDrmHtml, "14280001")).toMatchObject({
      drmProtected: false,
    });
    expect(extractOrfPageFacts(teaserDrmHtml, "99999999")).toMatchObject({
      drmProtected: true,
    });

    // 2. Progressive ORF MP4 on allowlisted apasfpd.sf.apa.at probes cleanly alongside free video page
    const orfMp4Url = "https://apasfpd.sf.apa.at/cms-worldwide/universum-1080p.mp4";
    const mp4Bytes = syntheticMp4(1920, 1080, ["deu"]);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const href = String(input);
        if (href === ORF_WEBSITE) return new Response(teaserDrmHtml, { status: 200 });
        if (href === orfMp4Url) return mp4RangeResponse(mp4Bytes, init!);
        return new Response("not found", { status: 404 });
      })
    );
    const mp4Facts = await orfSource.enrich(
      makeOrfItem({ url_video_hd: orfMp4Url, url_video: "", url_video_low: "" }),
      { budget: new HttpRequestBudget(6, 5_000) }
    );
    expect(mp4Facts).toMatchObject({
      sourceModule: "orf",
      status: "ok",
      audioLanguage: "de",
      width: 1920,
      height: 1080,
    });

    // 3. inspectOrfHls & resolveStream apply DEFAULT/AUTOSELECT/audioGroupId ranking + return secondaryAudio & subtitleTracks
    const rankedMaster = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g-main",LANGUAGE="de",NAME="Deutsch Stereo",AUTOSELECT=YES,URI="https://cdn-orf.example.invalid/orf/de-alt.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g-main",LANGUAGE="de",NAME="Deutsch Hauptton",DEFAULT=YES,AUTOSELECT=YES,URI="https://cdn-orf.example.invalid/orf/de-main.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="g-main",LANGUAGE="en",NAME="Originalton",URI="https://cdn-orf.example.invalid/orf/en-ov.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="de",NAME="Deutsch",URI="https://cdn-orf.example.invalid/orf/sub-de.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="g-other"
https://cdn-orf.example.invalid/orf/wrong-group.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080,AUDIO="g-main",SUBTITLES="subs"
https://cdn-orf.example.invalid/orf/main-1080.m3u8
`;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => new Response(rankedMaster, { status: 200 }))
    );
    const resolved = await orfSource.resolveStream!(ORF_HLS_URL, {
      budget: new HttpRequestBudget(4, 5_000),
    });
    expect(resolved).toMatchObject({
      videoUrl: "https://cdn-orf.example.invalid/orf/main-1080.m3u8",
      audioUrl: "https://cdn-orf.example.invalid/orf/de-main.m3u8",
      language: "de",
      secondaryAudio: {
        url: "https://cdn-orf.example.invalid/orf/en-ov.m3u8",
        language: "eng",
        title: "Originalton",
      },
      subtitleTracks: [
        expect.objectContaining({
          url: "https://cdn-orf.example.invalid/orf/sub-de.m3u8",
          language: "deu",
          format: "hls",
        }),
      ],
    });

    // 4. Per-sender `orf` proxy scope is actively evaluated on enrich & resolveStream (invalid proxy fails closed)
    vi.stubEnv("PINGUFUNK_PROXY_ORF_URL", "ftp://invalid-orf-proxy.example:21");
    await expect(
      orfSource.resolveStream!(ORF_HLS_URL, { budget: new HttpRequestBudget(4, 5_000) })
    ).rejects.toThrow(/proxy/i);
  });
});
