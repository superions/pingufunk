import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import type { ApiResultItem } from "@/types";
import { ardSource, ardEdition, getArdSource } from "./ard";
import {
  arteSource,
  isArteHls,
  parseArteHls,
  parseArteProgressiveEdition,
  arteHlsAudioMetadata,
} from "./arte";
import { enrichSourceAudio, clearEnrichmentMemoryState, getProvidersOverview } from "./registry";
import { genericSource } from "./generic";
import { srfSource } from "./srf";
import type { SourceModule } from "./types";

vi.mock("@/lib/settings", () => ({
  getSetting: async (key: string) =>
    (
      ({
        "provider.mediathekview.enabled": "true",
        "provider.orf.enabled": "false",
        "provider.srf.enabled": "false",
        "provider.youtube.enabled": "false",
      }) as Record<string, string>
    )[key] ?? null,
}));

function makeItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "ARD",
    topic: "Test",
    title: "Testfolge",
    description: "",
    filmlisteTimestamp: 1_700_000_000,
    duration: 2700,
    size: 100,
    url_website: "https://example.invalid/video",
    url_video: "https://cdn.example.invalid/video.mp4",
    url_video_hd: "",
    url_video_low: "",
    ...overrides,
  };
}

beforeEach(() => {
  clearEnrichmentMemoryState();
});

afterEach(() => {
  clearEnrichmentMemoryState();
  vi.unstubAllGlobals();
});

it("isolates throwing and slow source modules in the error firewall without aborting healthy items", async () => {
  let failingCalls = 0;
  const failingModule: SourceModule = {
    id: "ard",
    name: "Failing",
    description: "",
    matches: (item) => item.channel === "BROKEN",
    async enrich() {
      failingCalls++;
      throw new Error("Simulated upstream crash");
    },
  };
  const slowModule: SourceModule = {
    id: "arte",
    name: "Slow",
    description: "",
    matches: (item) => item.channel === "SLOW",
    async enrich(_item, ctx) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 500);
        ctx.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new Error("Aborted"));
        });
      });
      return null;
    },
  };
  const healthyModule: SourceModule = {
    id: "generic",
    name: "Healthy",
    description: "",
    matches: () => true,
    async enrich() {
      return {
        sourceModule: "generic",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        width: 1920,
        height: 1080,
        status: "ok",
      };
    },
  };

  const brokenItem = makeItem({ channel: "BROKEN", url_video: "https://cdn.invalid/broken.mp4" });
  const slowItem = makeItem({ channel: "SLOW", url_video: "https://cdn.invalid/slow.mp4" });
  const okItem = makeItem({ channel: "ZDF", url_video: "https://cdn.invalid/ok.mp4" });

  const result = await enrichSourceAudio([brokenItem, slowItem, okItem], undefined, {
    timeoutMs: 60,
    modules: [failingModule, slowModule, healthyModule],
  });

  expect(result.get(brokenItem)).toEqual([brokenItem]);
  expect(result.get(slowItem)).toEqual([slowItem]);
  expect(result.get(okItem)?.[0]).toMatchObject({ audioLanguage: "de" });

  // Negative cooldown prevents hammering the failing item again immediately.
  await enrichSourceAudio([brokenItem], undefined, {
    timeoutMs: 60,
    modules: [failingModule, healthyModule],
  });
  expect(failingCalls).toBe(1);
});

it("parses ARD tolerantly (availableTo: null, blockedByFsk with mediaCollection: null, BR/NDR CDN, AD vs standard, origLang=de without OV)", async () => {
  const id = Buffer.from("crid://ard.de/synthetic/br-item").toString("base64url");
  const stdUrl = "https://cdn-storage.br.de/MUJIuUOVBwQIbtChb6-f/standard.mp4";
  const adUrl = "https://mediandr-a.akamaihd.net/progressive/ad.mp4";

  // 1. blockedByFsk with mediaCollection: null returns null cleanly without throwing
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        widgets: [
          {
            id,
            type: "player_ondemand",
            blockedByFsk: true,
            availableTo: null,
            mediaCollection: null,
          },
        ],
      })
    )
  );
  expect(await getArdSource(id, new HttpRequestBudget())).toBeNull();

  // 2. availableTo: null + origLang=de + BR/NDR CDN + AD vs standard
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        widgets: [
          {
            id,
            type: "player_ondemand",
            blockedByLoginOnly: false,
            blockedByFsk: false,
            geoblocked: false,
            availableTo: null,
            mediaCollection: {
              embedded: {
                meta: { ovLanguageCode: "deu" },
                streams: [
                  {
                    kind: "main",
                    media: [
                      {
                        url: stdUrl,
                        mimeType: "video/mp4",
                        audios: [{ kind: "standard", languageCode: "deu" }],
                        maxHResolutionPx: 1920,
                        maxVResolutionPx: 1080,
                      },
                      {
                        url: adUrl,
                        mimeType: "video/mp4",
                        audios: [{ kind: "audio-description", languageCode: "deu" }],
                        maxHResolutionPx: 1280,
                        maxVResolutionPx: 720,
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

  const source = await getArdSource(id, new HttpRequestBudget());
  expect(source).not.toBeNull();
  expect(source!.availableUntil).toBeNull();
  // origLang=de on German production must NOT be marked OV!
  expect(ardEdition(source!.media, stdUrl)).toEqual({
    audioLanguage: "de",
    originalVersion: false,
    audioDescription: false,
    clearSpeech: false,
  });
  expect(ardEdition(source!.media, adUrl)).toEqual({
    audioLanguage: "de",
    originalVersion: false,
    audioDescription: true,
    clearSpeech: false,
  });
  expect(
    ardSource.matches(makeItem({ url_website: `https://www.ardmediathek.de/video/${id}` }))
  ).toBe(true);
  expect(ardSource.supportsStreaming).toBe(true);
});

it("handles ARTE LANGUAGE='de' over voa-deu, VA-STA without SUBBED, multi-track HLS, arbitrary HTTPS host and non-avc1 codecs", async () => {
  // 1. Explicit LANGUAGE="de" with voa-deu is German standard, NOT OV
  expect(arteHlsAudioMetadata("de", "tv.arte.audio.version.voa-deu")).toEqual({
    audioLanguage: "de",
    originalVersion: false,
    audioDescription: false,
  });

  // 2. VA-STA MP4 filename decodes to German audio (and subtitleLanguage "de", NOT OV/SUBBED)
  const vaSta = "https://cdn.arte-provider.example/am/123456-001-A_SQ_0_VA-STA_1_MP4-2200.mp4";
  expect(parseArteProgressiveEdition(vaSta, "123456-001-A")).toEqual({
    audioLanguage: "de",
    originalVersion: false,
    audioDescription: false,
    subtitleLanguage: "de",
  });

  // 3. Multi-track HLS on arbitrary HTTPS host with hvc1 codec selects deterministic German standard track
  const master = "https://cdn-alt.arte-edge.example/api/manifest/v1/Generate/de/123456-001-A.m3u8";
  expect(isArteHls(master, "123456-001-A")).toBe(true);
  const manifest = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch AD",CHARACTERISTICS="tv.arte.audio.version.vaaud-deu,public.accessibility.describes-video",URI="https://media.arte-edge.example/ad.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch Klare Sprache",CHARACTERISTICS="public.accessibility.enhances-speech-intelligibility",URI="https://media.arte-edge.example/clear.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch Stereo",DEFAULT=YES,CHARACTERISTICS="tv.arte.audio.version.voa-deu",URI="https://media.arte-edge.example/de-stereo.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch 5.1",DEFAULT=NO,CHARACTERISTICS="tv.arte.audio.version.va-deu",URI="https://media.arte-edge.example/de-51.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="fr",NAME="Français AD",CHARACTERISTICS="tv.arte.audio.version.vfaud-fra,public.accessibility.describes-video",URI="https://media.arte-edge.example/fr-ad.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="fr",NAME="Français (OV)",CHARACTERISTICS="tv.arte.audio.version.vof-fra",URI="https://media.arte-edge.example/fr-ov.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="de",NAME="Deutsch (HoH)",CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound",URI="https://media.arte-edge.example/sub-de.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="fr",NAME="Français",URI="https://media.arte-edge.example/sub-fr.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=6800000,AVERAGE-BANDWIDTH=5900000,CODECS="hvc1.1.6.L120.90,mp4a.40.2",RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="subs"
https://media.arte-edge.example/video-1080.m3u8
`;
  const parsed = parseArteHls(manifest, master);
  expect(parsed).toMatchObject({
    videoUrl: "https://media.arte-edge.example/video-1080.m3u8",
    audioUrl: "https://media.arte-edge.example/de-stereo.m3u8",
    width: 1920,
    height: 1080,
    bandwidthBps: 5_900_000,
    originalVersion: false,
    clearSpeech: false,
    subtitleLanguages: ["de", "fr"],
    hohSubtitleLanguages: ["de"],
    secondaryAudio: {
      url: "https://media.arte-edge.example/fr-ov.m3u8",
      language: "fra",
      title: "Français (OV)",
    },
  });
  expect(parsed.subtitleTracks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        url: "https://media.arte-edge.example/sub-de.m3u8",
        language: "deu",
        format: "hls",
        hearingImpaired: true,
      }),
    ])
  );

  // 3b. F1.4: arteSource.enrich & enrichRenditions forward bandwidthBps, subtitleLanguages and direct url_subtitle with 0 extra HTTP requests
  const directVtt = "https://media.arte-edge.example/sub-de.vtt";
  const fetchHls = vi.fn<typeof globalThis.fetch>(
    async () => new Response(manifest, { status: 200 })
  );
  vi.stubGlobal("fetch", fetchHls);
  const arteHlsItem = makeItem({
    channel: "ARTE.DE",
    url_website: "https://www.arte.tv/de/videos/123456-001-A/example/",
    url_video_hd: master,
    url_video: "",
    url_video_low: "",
    url_subtitle: directVtt,
  });
  const hlsRenditions = await arteSource.enrichRenditions!(arteHlsItem, {
    budget: new HttpRequestBudget(4, 5_000),
  });
  expect(fetchHls).toHaveBeenCalledTimes(1);
  expect(hlsRenditions).toHaveLength(1);
  expect(hlsRenditions![0]).toMatchObject({
    audioLanguage: "de",
    bandwidthBps: 5_900_000,
    subtitleLanguage: "de",
    subtitleLanguages: ["de", "fr"],
    sourceSubtitleTracks: [
      { url: directVtt, language: "deu", format: "vtt", hearingImpaired: true },
    ],
  });
  expect(hlsRenditions![0].sourceSubtitleTracks?.some((t) => t.url.endsWith(".m3u8"))).toBe(false);

  // 4. 404 returns null cleanly
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () => new Response("Not Found", { status: 404 }))
  );
  expect(
    await arteSource.enrich(
      makeItem({
        url_website: "https://www.arte.tv/de/videos/123456-001-A/missing/",
        url_video: "https://cdn.example.invalid/other.mp4",
      }),
      { budget: new HttpRequestBudget() }
    )
  ).toBeNull();
});

it("serves the preserved /api/providers contract directly from src/sources/registry", async () => {
  const providers = await getProvidersOverview();
  expect(providers.map((p) => p.id)).toEqual(["mediathekview", "orf", "srf", "youtube"]);
  expect(providers[0].status).toEqual({ enabled: true, healthy: true });
});

it("never emits empty status='ok' enrichments from SRF or generic MP4 probes without extracted facts", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () => new Response("Not Found", { status: 404 }))
  );
  expect(
    await srfSource.enrich(
      makeItem({
        channel: "SRF",
        url_video: "https://cdn.srf.example/episode.mp4",
      }),
      { budget: new HttpRequestBudget() }
    )
  ).toBeNull();
  expect(
    await genericSource.enrich(
      makeItem({
        channel: "ZDF",
        url_video: "https://cdn.zdf.example/unprobeable.mp4",
      }),
      { budget: new HttpRequestBudget() }
    )
  ).toBeNull();
});

it("splits ARTE Player v2 DE/FR rendition slots, drops conflicting dimensions, and preserves per-slot cache fidelity", async () => {
  const { selectLanguageVariants } = await import("@/lib/language-editions");
  const { DEFAULT_LANGUAGE_POLICY } = await import("@/lib/language-policy");
  const germanUrl = "https://fixture.akamaized.net/german.mp4";
  const frenchUrl = "https://fixture.akamaized.net/french.mp4";
  const baseItem = makeItem({
    channel: "ARTE.DE",
    url_website: "https://www.arte.tv/de/videos/123456-001-A/synthetic/",
    url_video_hd: germanUrl,
    url_video: frenchUrl,
    url_video_low: "",
  });

  // 1. Distinct DE (720p VA) + FR (VOF-STA) slots split cleanly so language selection keeps only DE
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        data: {
          attributes: {
            metadata: {
              providerId: "123456-001-A",
              title: "Synthetic Media",
              link: { url: "https://www.arte.tv/de/videos/123456-001-A/synthetic/" },
              duration: { seconds: 600 },
            },
            streams: [
              {
                protocol: "HTTPS",
                url: germanUrl,
                versions: [{ eStat: { ml5: "VA" } }],
                width: 1280,
                height: 720,
              },
              {
                protocol: "HTTPS",
                url: frenchUrl,
                versions: [{ eStat: { ml5: "VOF-STA" } }],
              },
            ],
          },
        },
      })
    )
  );
  const split = await arteSource.enrichRenditions!(baseItem, { budget: new HttpRequestBudget() });
  expect(split).toHaveLength(2);
  expect(split![0]).toMatchObject({
    url_video_hd: germanUrl,
    url_video: "",
    audioLanguage: "de",
    originalVersion: false,
    sourceVideoDimensions: [{ url: germanUrl, width: 1280, height: 720 }],
  });
  expect(split![1]).toMatchObject({
    url_video_hd: "",
    url_video: frenchUrl,
    audioLanguage: "fr",
    originalVersion: true,
  });
  const selected = selectLanguageVariants(split!, DEFAULT_LANGUAGE_POLICY);
  expect(selected).toHaveLength(1);
  expect(selected[0].url_video_hd).toBe(germanUrl);

  // 2. Conflicting dimensions for the exact same URL omit sourceVideoDimensions (honest UNKNOWN)
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        data: {
          attributes: {
            metadata: {
              providerId: "123456-001-A",
              title: "Synthetic Media",
              link: { url: "https://www.arte.tv/de/videos/123456-001-A/synthetic/" },
              duration: { seconds: 600 },
            },
            streams: [
              {
                protocol: "HTTPS",
                url: germanUrl,
                versions: [{ eStat: { ml5: "VA" } }],
                width: 1280,
                height: 720,
              },
              {
                protocol: "HTTPS",
                url: germanUrl,
                versions: [{ eStat: { ml5: "VA" } }],
                width: 1920,
                height: 1080,
              },
            ],
          },
        },
      })
    )
  );
  const conflicting = await arteSource.enrichRenditions!(baseItem, {
    budget: new HttpRequestBudget(),
  });
  expect(conflicting).toHaveLength(1);
  expect(conflicting![0].audioLanguage).toBe("de");
  expect(conflicting![0].sourceVideoDimensions).toBeUndefined();
});

it("truthfully inspects non-German (VOF) and audio-description (VAAUD) ARTE HLS manifests without leaking through LanguagePolicy", async () => {
  const { selectLanguageVariants } = await import("@/lib/language-editions");
  const { DEFAULT_LANGUAGE_POLICY } = await import("@/lib/language-policy");
  const masterDe =
    "https://manifest-arte.akamaized.net/api/manifest/v1/Generate/de/007577-000-A.m3u8";
  const masterFr =
    "https://manifest-arte.akamaized.net/api/manifest/v1/Generate/fr/007577-000-F.m3u8";
  const masterAd =
    "https://manifest-arte.akamaized.net/api/manifest/v1/Generate/de/007577-000-B.m3u8";

  const deManifest = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch",DEFAULT=YES,CHARACTERISTICS="tv.arte.audio.version.va-sta",URI="https://media.arte-edge.example/de.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080,AUDIO="aud"
https://media.arte-edge.example/video-de.m3u8
`;
  const vofManifest = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="fr",NAME="Français (OV)",DEFAULT=YES,CHARACTERISTICS="tv.arte.audio.version.vof-fra",URI="https://media.arte-edge.example/fr-vof.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080,AUDIO="aud"
https://media.arte-edge.example/video-fr.m3u8
`;
  const vaaudManifest = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch AD",DEFAULT=YES,CHARACTERISTICS="tv.arte.audio.version.vaaud-deu,public.accessibility.describes-video",URI="https://media.arte-edge.example/de-ad.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080,AUDIO="aud"
https://media.arte-edge.example/video-ad.m3u8
`;

  // Strict stream resolution continues to reject non-German and AD-only manifests.
  expect(() => parseArteHls(vofManifest, masterFr)).toThrow("German standard audio unavailable");
  expect(() => parseArteHls(vaaudManifest, masterAd)).toThrow("German standard audio unavailable");

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url === masterDe) return new Response(deManifest, { status: 200 });
      if (url === masterFr) return new Response(vofManifest, { status: 200 });
      if (url === masterAd) return new Response(vaaudManifest, { status: 200 });
      return new Response("Not Found", { status: 404 });
    })
  );

  const deItem = makeItem({
    channel: "ARTE.DE",
    title: "Wahl der Waffen",
    url_website: "https://www.arte.tv/de/videos/007577-000-A/wahl-der-waffen/",
    url_video_hd: masterDe,
    url_video: "",
  });
  const frItem = makeItem({
    channel: "ARTE.FR",
    title: "Le choix des armes",
    url_website: "https://www.arte.tv/fr/videos/007577-000-F/le-choix-des-armes/",
    url_video_hd: masterFr,
    url_video: "",
  });
  const adItem = makeItem({
    channel: "ARTE.DE",
    title: "Wahl der Waffen",
    url_website: "https://www.arte.tv/de/videos/007577-000-B/wahl-der-waffen-ad/",
    url_video_hd: masterAd,
    url_video: "",
  });

  const enrichedMap = await enrichSourceAudio([deItem, frItem, adItem], new HttpRequestBudget(), {
    modules: [arteSource],
  });
  const expanded = [deItem, frItem, adItem].flatMap((item) => enrichedMap.get(item) ?? [item]);
  expect(enrichedMap.get(frItem)?.[0]).toMatchObject({
    audioLanguage: "fr",
    originalVersion: true,
  });
  expect(enrichedMap.get(frItem)?.[0]?.audioDescription).toBeFalsy();
  expect(enrichedMap.get(adItem)?.[0]).toMatchObject({
    audioLanguage: "de",
    audioDescription: true,
  });

  // Under default LanguagePolicy, only the verified German standard edition survives.
  const selected = selectLanguageVariants(expanded, DEFAULT_LANGUAGE_POLICY);
  expect(selected).toHaveLength(1);
  expect(selected[0].url_video_hd).toBe(masterDe);
});

it("isolates per-item HTTP request budgets across concurrent workers and skips redundant generic fallback after timeout", async () => {
  const multiAttemptModule: SourceModule = {
    id: "zdf",
    name: "MultiAttempt",
    description: "",
    matches: (item) => item.channel === "ZDF",
    async enrich(_item, ctx) {
      // 3 attempts per item across 6 items = 18 attempts (> caller's shared budget of 10).
      ctx.budget?.takeAttempt();
      ctx.budget?.takeAttempt();
      ctx.budget?.takeAttempt();
      return {
        sourceModule: "zdf",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        width: 1920,
        height: 1080,
        status: "ok",
      };
    },
  };
  const callerBudget = new HttpRequestBudget(10, 10_000);
  const sixItems = Array.from({ length: 6 }, (_, i) =>
    makeItem({
      channel: "ZDF",
      url_video: `https://cdn.zdf.example/item-${i}.mp4`,
    })
  );
  const budgetResult = await enrichSourceAudio(sixItems, callerBudget, {
    concurrency: 5,
    modules: [multiAttemptModule],
  });
  for (const item of sixItems) {
    expect(budgetResult.get(item)?.[0]).toMatchObject({ audioLanguage: "de" });
  }
  expect(callerBudget.remainingAttempts).toBe(10);

  // Timeout in a primary source module must not invoke a second full timeout in genericSource.
  const fallbackFetchSpy = vi.fn<typeof globalThis.fetch>(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return new Response(null, { status: 200 });
  });
  vi.stubGlobal("fetch", fallbackFetchSpy);
  const hangingModule: SourceModule = {
    id: "ard",
    name: "Hanging",
    description: "",
    matches: () => true,
    async enrich(_item, ctx) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 500);
        ctx.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("Aborted"));
        });
      });
      return null;
    },
  };
  const slowItem = makeItem({
    channel: "ARD",
    url_video: "https://cdn.ard.example/stalled-item.mp4",
  });
  const started = Date.now();
  const timeoutResult = await enrichSourceAudio([slowItem], new HttpRequestBudget(10, 10_000), {
    timeoutMs: 60,
    modules: [hangingModule],
  });
  const elapsedMs = Date.now() - started;
  expect(timeoutResult.get(slowItem)).toEqual([slowItem]);
  expect(fallbackFetchSpy).not.toHaveBeenCalled();
  expect(elapsedMs).toBeLessThan(200);
});
