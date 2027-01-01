import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FetchBudgetError, HttpRequestBudget } from "@/lib/fetch-retry";
import { parseHlsMasterManifest } from "@/lib/hls-manifest";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import { isProbeableMp4, probeMp4MediaFacts } from "@/lib/mp4-audio-language";
import { logger } from "@/lib/logger";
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
import {
  getStoredEnrichment,
  getStoredEnrichments,
  isInNegativeCooldown,
  urlIdentityHash,
} from "./enrichment-store";
import { genericSource } from "./generic";
import { sourceModules } from "./modules";
import { srfSource } from "./srf";
import {
  DEFAULT_HTTP_ENRICHMENT_PROFILE,
  DEFAULT_SUBPROCESS_ENRICHMENT_PROFILE,
  SOURCE_MODULE_DISPLAY_NAMES,
  type SourceModule,
} from "./types";

const prismaSourceEnrichmentMock = vi.hoisted(() => ({
  findUnique: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => null),
  findMany: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []),
  upsert: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({})),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    sourceEnrichment: prismaSourceEnrichmentMock,
  },
}));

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
  getCredentialSetting: async () => null,
}));

beforeEach(() => {
  setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
});
afterEach(() => {
  setHostLookupImplementationForTests(null);
});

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
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("isolates throwing and slow source modules in the error firewall without aborting healthy items", async () => {
  let failingCalls = 0;
  const failingModule: SourceModule = {
    id: "ard",
    displayName: "ARD",
    name: "Failing",
    description: "",
    enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
    matches: (item) => item.channel === "BROKEN",
    async enrich() {
      failingCalls++;
      throw new Error("Simulated upstream crash");
    },
  };
  const slowModule: SourceModule = {
    id: "arte",
    displayName: "ARTE",
    name: "Slow",
    description: "",
    enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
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
    displayName: "Generic",
    name: "Healthy",
    description: "",
    enrichmentProfile: { ...DEFAULT_HTTP_ENRICHMENT_PROFILE, fallbackToGeneric: false },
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

  // 3b. F1.4 + P2.5: arteSource.enrich & enrichRenditions forward bandwidthBps, subtitleLanguages,
  //     and direct url_subtitle with 0 subtitle fetches (HLS manifest + best-effort Player v2 rights lookup).
  const directVtt = "https://media.arte-edge.example/sub-de.vtt";
  const fetchHls = vi.fn<typeof globalThis.fetch>(async (input) => {
    const target = String(input);
    if (target === master) return new Response(manifest, { status: 200 });
    return new Response("Not Found", { status: 404 });
  });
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
  expect(fetchHls.mock.calls.map(([input]) => String(input))).toEqual([
    master,
    "https://api.arte.tv/api/player/v2/config/de/123456-001-A",
  ]);
  expect(hlsRenditions).toHaveLength(1);
  expect(hlsRenditions![0]).toMatchObject({
    audioLanguage: "de",
    bandwidthBps: 5_900_000,
    subtitleLanguage: "de",
    subtitleLanguages: ["de", "fr"],
    sourceSubtitleTracks: [
      { url: directVtt, language: "deu", format: "vtt", hearingImpaired: true },
      {
        url: "https://media.arte-edge.example/sub-fr.m3u8",
        language: "fra",
        format: "hls",
        label: "Français",
      },
    ],
    sourceAudioTracks: [
      { language: "de", kind: "standard" },
      {
        language: "fra",
        kind: "original",
        label: "Français (OV)",
        url: "https://media.arte-edge.example/fr-ov.m3u8",
      },
    ],
  });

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
    displayName: "ZDF",
    name: "MultiAttempt",
    description: "",
    enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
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
    displayName: "ARD",
    name: "Hanging",
    description: "",
    enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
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

it("enforces max 2 concurrent YouTube enrichments, applies 10s YouTube vs 4s HTTP defaults, and caps by parentBudget.deadlineAt", async () => {
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");

  // 1. Concurrency cap: max 2 concurrent YouTube subprocess enrichments even when caller asks for 5.
  let activeYt = 0;
  let peakYt = 0;
  const seenTimeouts: number[] = [];
  const ytModule: SourceModule = {
    id: "youtube",
    displayName: "YouTube",
    name: "YouTube",
    description: "",
    enrichmentProfile: DEFAULT_SUBPROCESS_ENRICHMENT_PROFILE,
    matches: (item) => item.sourceProviderId === "youtube" || Boolean(item.sourceRef),
    async enrich(_item, ctx) {
      activeYt++;
      peakYt = Math.max(peakYt, activeYt);
      if (ctx.timeoutMs !== undefined) seenTimeouts.push(ctx.timeoutMs);
      try {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return {
          sourceModule: "youtube",
          audioLanguage: "de",
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          width: 1920,
          height: 1080,
          status: "ok",
        };
      } finally {
        activeYt--;
      }
    },
  };

  const ytItems = Array.from({ length: 5 }, (_, i) =>
    makeItem({
      channel: "YouTube",
      sourceProviderId: "youtube",
      url_website: `https://www.youtube.com/watch?v=semCap0000${i}`,
      url_video: `https://www.youtube.com/watch?v=semCap0000${i}`,
    })
  );
  const semResult = await enrichSourceAudio(ytItems, new HttpRequestBudget(10, 15_000), {
    concurrency: 5,
    modules: [ytModule],
  });
  expect(peakYt).toBe(2);
  for (const item of ytItems) {
    expect(semResult.get(item)?.[0]).toMatchObject({ audioLanguage: "de" });
  }
  expect(seenTimeouts).toHaveLength(5);
  for (const timeout of seenTimeouts) {
    expect(timeout).toBeGreaterThanOrEqual(9_000);
    expect(timeout).toBeLessThanOrEqual(10_000);
  }

  // 1b. Cross-caller semaphore sharing via globalThis Symbol.for + waiter abort/deadline expiry
  //     must never leak permits.
  expect(
    (globalThis as Record<symbol, unknown>)[
      Symbol.for("pingufunk.singleton.sources.enrichmentSemaphores.v1")
    ]
  ).toBeDefined();
  peakYt = 0;
  activeYt = 0;
  const crossA = ytItems.slice(0, 2).map((item, idx) => ({
    ...item,
    url_website: `https://www.youtube.com/watch?v=crossA0000${idx}`,
    url_video: `https://www.youtube.com/watch?v=crossA0000${idx}`,
  }));
  const crossB = ytItems.slice(0, 2).map((item, idx) => ({
    ...item,
    url_website: `https://www.youtube.com/watch?v=crossB0000${idx}`,
    url_video: `https://www.youtube.com/watch?v=crossB0000${idx}`,
  }));
  await Promise.all([
    enrichSourceAudio(crossA, new HttpRequestBudget(10, 15_000), {
      concurrency: 2,
      modules: [ytModule],
    }),
    enrichSourceAudio(crossB, new HttpRequestBudget(10, 15_000), {
      concurrency: 2,
      modules: [ytModule],
    }),
  ]);
  expect(peakYt).toBe(2);

  // Hold both permits while two queued waiters exit via AbortSignal and short parent deadline,
  // then confirm both permits are cleanly released for subsequent calls.
  let enteredHolders = 0;
  let notifyBothHeld!: () => void;
  const bothHeld = new Promise<void>((resolve) => {
    notifyBothHeld = resolve;
  });
  let releaseHolders!: () => void;
  const holdGate = new Promise<void>((resolve) => {
    releaseHolders = resolve;
  });
  const blockingYtModule: SourceModule = {
    ...ytModule,
    async enrich() {
      enteredHolders++;
      if (enteredHolders === 2) notifyBothHeld();
      await holdGate;
      return {
        sourceModule: "youtube",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        status: "ok",
      };
    },
  };
  const holderItems = [0, 1].map((idx) =>
    makeItem({
      channel: "YouTube",
      sourceProviderId: "youtube",
      url_website: `https://www.youtube.com/watch?v=hold000000${idx}`,
      url_video: `https://www.youtube.com/watch?v=hold000000${idx}`,
    })
  );
  const waiterAbortItem = makeItem({
    channel: "YouTube",
    sourceProviderId: "youtube",
    url_website: "https://www.youtube.com/watch?v=waitAbort01",
    url_video: "https://www.youtube.com/watch?v=waitAbort01",
  });
  const waiterDeadlineItem = makeItem({
    channel: "YouTube",
    sourceProviderId: "youtube",
    url_website: "https://www.youtube.com/watch?v=waitDeadl01",
    url_video: "https://www.youtube.com/watch?v=waitDeadl01",
  });
  const holderPromise = enrichSourceAudio(holderItems, new HttpRequestBudget(10, 15_000), {
    concurrency: 2,
    modules: [blockingYtModule],
  });
  await bothHeld;
  const abortCtrl = new AbortController();
  const abortWaiter = enrichSourceAudio([waiterAbortItem], new HttpRequestBudget(4, 15_000), {
    signal: abortCtrl.signal,
    modules: [blockingYtModule],
  });
  const deadlineWaiter = enrichSourceAudio([waiterDeadlineItem], new HttpRequestBudget(4, 25), {
    modules: [blockingYtModule],
  });
  // Yield briefly so abortWaiter enters the semaphore's waiters queue before aborting.
  await new Promise((resolve) => setTimeout(resolve, 5));
  abortCtrl.abort();
  const [abortedMap, deadlineMap] = await Promise.all([abortWaiter, deadlineWaiter]);
  expect(abortedMap.get(waiterAbortItem)).toEqual([waiterAbortItem]);
  expect(deadlineMap.get(waiterDeadlineItem)).toEqual([waiterDeadlineItem]);
  releaseHolders();
  await holderPromise;

  peakYt = 0;
  activeYt = 0;
  const afterItems = [0, 1].map((idx) =>
    makeItem({
      channel: "YouTube",
      sourceProviderId: "youtube",
      url_website: `https://www.youtube.com/watch?v=afterLeak0${idx}`,
      url_video: `https://www.youtube.com/watch?v=afterLeak0${idx}`,
    })
  );
  const afterMap = await enrichSourceAudio(afterItems, new HttpRequestBudget(10, 15_000), {
    concurrency: 2,
    modules: [ytModule],
  });
  expect(peakYt).toBe(2);
  for (const item of afterItems) {
    expect(afterMap.get(item)?.[0]).toMatchObject({ audioLanguage: "de" });
  }

  // 1c. Unclipped FetchBudgetError from a primary module must not trigger genericSource fallback.
  const genericFetchSpy = vi.spyOn(globalThis, "fetch");
  const budgetErrItem = makeItem({
    channel: "ZDF",
    url_website: "https://www.zdf.de/video/budget-err-no-fallback",
    url_video: "https://nrodlzdf-a.akamaihd.net/none/budget-err-no-fallback.mp4",
  });
  const budgetErrMod: SourceModule = {
    id: "zdf",
    displayName: "ZDF",
    name: "ZDF",
    description: "",
    enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
    matches: (item) => item === budgetErrItem,
    async enrich() {
      throw new FetchBudgetError();
    },
  };
  const budgetErrResult = await enrichSourceAudio(
    [budgetErrItem],
    new HttpRequestBudget(24, 15_000),
    { modules: [budgetErrMod] }
  );
  expect(budgetErrResult.get(budgetErrItem)).toEqual([budgetErrItem]);
  expect(genericFetchSpy).not.toHaveBeenCalled();
  genericFetchSpy.mockRestore();

  // 2. Default timeout profile (4s HTTP vs 10s YouTube) and strict cap by parentBudget.deadlineAt.
  vi.useFakeTimers();
  let httpTimeoutSeen = 0;
  let ytTimeoutSeen = 0;
  let httpAborted = false;
  let ytAborted = false;

  const hangingHttpModule: SourceModule = {
    id: "zdf",
    displayName: "ZDF",
    name: "ZDF",
    description: "",
    enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
    matches: (item) => item.channel === "ZDF",
    async enrich(_item, ctx) {
      httpTimeoutSeen = ctx.timeoutMs ?? 0;
      await new Promise<never>((_resolve, reject) => {
        ctx.signal?.addEventListener(
          "abort",
          () => {
            httpAborted = true;
            reject(new Error("Aborted"));
          },
          { once: true }
        );
      });
      return null;
    },
  };
  const hangingYtModule: SourceModule = {
    id: "youtube",
    displayName: "YouTube",
    name: "YouTube",
    description: "",
    enrichmentProfile: DEFAULT_SUBPROCESS_ENRICHMENT_PROFILE,
    matches: (item) => item.sourceProviderId === "youtube",
    async enrich(_item, ctx) {
      ytTimeoutSeen = ctx.timeoutMs ?? 0;
      await new Promise<never>((_resolve, reject) => {
        ctx.signal?.addEventListener(
          "abort",
          () => {
            ytAborted = true;
            reject(new Error("Aborted"));
          },
          { once: true }
        );
      });
      return null;
    },
  };

  const httpItem = makeItem({
    channel: "ZDF",
    url_video: "https://cdn.zdf.example/profile-http-timeout.mp4",
  });
  const ytItem = makeItem({
    channel: "YouTube",
    sourceProviderId: "youtube",
    url_website: "https://www.youtube.com/watch?v=profileYt10s",
    url_video: "https://www.youtube.com/watch?v=profileYt10s",
  });

  const mixedPromise = enrichSourceAudio([httpItem, ytItem], new HttpRequestBudget(10, 15_000), {
    modules: [hangingHttpModule, hangingYtModule],
  });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(httpTimeoutSeen).toBe(4_000);
  expect(ytTimeoutSeen).toBe(10_000);
  expect(httpAborted).toBe(true);
  expect(ytAborted).toBe(false);

  await vi.advanceTimersByTimeAsync(6_000);
  expect(ytAborted).toBe(true);
  await mixedPromise;

  // 3. Tighter parentBudget.deadlineAt strictly caps YouTube's 10s default without negative cooldown.
  let cappedTimeoutSeen = 0;
  let cappedAborted = false;
  const cappedYtItem = makeItem({
    channel: "YouTube",
    sourceProviderId: "youtube",
    url_website: "https://www.youtube.com/watch?v=cappedParent6s",
    url_video: "https://www.youtube.com/watch?v=cappedParent6s",
  });
  const cappedYtMod: SourceModule = {
    ...hangingYtModule,
    async enrich(_item, ctx) {
      cappedTimeoutSeen = ctx.timeoutMs ?? 0;
      await new Promise<never>((_resolve, reject) => {
        ctx.signal?.addEventListener(
          "abort",
          () => {
            cappedAborted = true;
            reject(new Error("Aborted"));
          },
          { once: true }
        );
      });
      return null;
    },
  };
  const cappedPromise = enrichSourceAudio([cappedYtItem], new HttpRequestBudget(10, 6_000), {
    modules: [cappedYtMod],
  });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(6_000);
  const cappedResult = await cappedPromise;
  expect(cappedTimeoutSeen).toBe(6_000);
  expect(cappedAborted).toBe(true);
  expect(cappedResult.get(cappedYtItem)).toEqual([cappedYtItem]);
  expect(isInNegativeCooldown(urlIdentityHash(cappedYtItem.url_video))).toBe(false);
});

it("leaves items neutral without negative cooldown when parent budget is already exhausted or clipped", async () => {
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
  vi.useFakeTimers();

  let enrichCalls = 0;
  const healthyMod: SourceModule = {
    id: "zdf",
    displayName: "ZDF",
    name: "HealthyZdf",
    description: "",
    enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
    matches: () => true,
    async enrich() {
      enrichCalls++;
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
  const hangingMod: SourceModule = {
    id: "zdf",
    displayName: "ZDF",
    name: "HangingZdf",
    description: "",
    enrichmentProfile: DEFAULT_HTTP_ENRICHMENT_PROFILE,
    matches: () => true,
    async enrich(_item, ctx) {
      await new Promise<never>((_resolve, reject) => {
        ctx.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
      });
      return null;
    },
  };

  // A. Expired parent budget deadline leaves item neutral, runs 0 calls, and sets no cooldown.
  const expiredItem = makeItem({
    channel: "ZDF",
    url_video: "https://cdn.zdf.example/expired-parent-budget.mp4",
  });
  const expiredBudget = new HttpRequestBudget(10, 1_000);
  await vi.advanceTimersByTimeAsync(1_500);
  const expiredRes = await enrichSourceAudio([expiredItem], expiredBudget, {
    modules: [healthyMod],
  });
  expect(expiredRes.get(expiredItem)).toEqual([expiredItem]);
  expect(enrichCalls).toBe(0);
  expect(isInNegativeCooldown(urlIdentityHash(expiredItem.url_video))).toBe(false);

  // Immediate retry with a fresh budget succeeds because no negative cooldown was set.
  const retriedRes = await enrichSourceAudio([expiredItem], new HttpRequestBudget(10, 10_000), {
    modules: [healthyMod],
  });
  expect(retriedRes.get(expiredItem)?.[0]).toMatchObject({ audioLanguage: "de" });
  expect(enrichCalls).toBe(1);

  // B. Parent budget with 0 remaining attempts also stays neutral without negative cooldown.
  const depletedItem = makeItem({
    channel: "ZDF",
    url_video: "https://cdn.zdf.example/depleted-attempts-budget.mp4",
  });
  const depletedBudget = new HttpRequestBudget(1, 10_000);
  depletedBudget.takeAttempt();
  const depletedRes = await enrichSourceAudio([depletedItem], depletedBudget, {
    modules: [healthyMod],
  });
  expect(depletedRes.get(depletedItem)).toEqual([depletedItem]);
  expect(enrichCalls).toBe(1);
  expect(isInNegativeCooldown(urlIdentityHash(depletedItem.url_video))).toBe(false);

  // C. Parent deadline clipping a 4s HTTP item down to 500ms does NOT mark negative cooldown.
  const clippedItem = makeItem({
    channel: "ZDF",
    url_video: "https://cdn.zdf.example/clipped-parent-budget.mp4",
  });
  const clippedPromise = enrichSourceAudio([clippedItem], new HttpRequestBudget(10, 500), {
    modules: [hangingMod],
  });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(500);
  const clippedRes = await clippedPromise;
  expect(clippedRes.get(clippedItem)).toEqual([clippedItem]);
  expect(isInNegativeCooldown(urlIdentityHash(clippedItem.url_video))).toBe(false);

  // D. Control case: genuine full 4s source timeout under ample parent budget DOES set cooldown.
  const genuineSlowItem = makeItem({
    channel: "ZDF",
    url_video: "https://cdn.zdf.example/genuine-4s-timeout.mp4",
  });
  const genuinePromise = enrichSourceAudio([genuineSlowItem], new HttpRequestBudget(10, 15_000), {
    modules: [hangingMod],
  });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(4_000);
  const genuineRes = await genuinePromise;
  expect(genuineRes.get(genuineSlowItem)).toEqual([genuineSlowItem]);
  expect(isInNegativeCooldown(urlIdentityHash(genuineSlowItem.url_video))).toBe(true);
});

it("shares enrichment negative cooldown state across module reloads via globalThis", async () => {
  vi.resetModules();
  const storeA = await import("./enrichment-store");
  vi.resetModules();
  const storeB = await import("./enrichment-store");

  storeA.markNegativeCooldown("cross-bundle-cooldown-key", 60_000);
  expect(storeB.isInNegativeCooldown("cross-bundle-cooldown-key")).toBe(true);
  storeB.clearEnrichmentMemoryState();
  expect(storeA.isInNegativeCooldown("cross-bundle-cooldown-key")).toBe(false);
});

it("keeps client-safe SOURCE_MODULE_DISPLAY_NAMES in 1:1 parity with built-in SourceModules and runs an injected 8th SourceModule declaratively (E3.3)", async () => {
  expect(sourceModules).toHaveLength(7);
  for (const mod of sourceModules) {
    expect(SOURCE_MODULE_DISPLAY_NAMES[mod.id]).toBe(mod.displayName);
    expect(mod.enrichmentProfile.timeoutMs).toBeGreaterThan(0);
    expect(mod.enrichmentProfile.maxConcurrency).toBeGreaterThan(0);
  }

  let active = 0;
  let maxObservedActive = 0;
  let observedTimeoutMs = 0;
  const fetchSpy = vi.fn<typeof globalThis.fetch>(async () => new Response("", { status: 404 }));
  vi.stubGlobal("fetch", fetchSpy);

  const customModule: SourceModule = {
    // Exercise declarative profile independent of built-in module IDs.
    id: "orf",
    displayName: "Custom8",
    name: "Synthetic 8th Broadcaster",
    description: "Declarative capability test module",
    enrichmentProfile: {
      timeoutMs: 1_234,
      maxConcurrency: 1,
      fallbackToGeneric: false,
      warmupLane: "http",
    },
    matches: (item) => item.channel === "CUSTOM8",
    async enrich(item, ctx) {
      active++;
      maxObservedActive = Math.max(maxObservedActive, active);
      observedTimeoutMs = ctx.timeoutMs ?? 0;
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      if (item.title === "NullResult") {
        // Must NOT fall back to genericSource MP4 probing because fallbackToGeneric === false.
        return null;
      }
      return {
        sourceModule: "orf",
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

  const items = [1, 2, 3].map((n) =>
    makeItem({
      channel: "CUSTOM8",
      title: `Episode ${n}`,
      url_video: `https://cdn.custom8.example/ep-${n}.mp4`,
    })
  );
  const nullItem = makeItem({
    channel: "CUSTOM8",
    title: "NullResult",
    url_video: "https://pdvideosdaserste-a.akamaihd.net/custom8-no-fallback.mp4",
  });

  const enriched = await enrichSourceAudio(
    [...items, nullItem],
    new HttpRequestBudget(20, 10_000),
    { modules: [customModule], concurrency: 4 }
  );

  expect(maxObservedActive).toBe(1);
  expect(observedTimeoutMs).toBe(1_234);
  for (const item of items) {
    expect(enriched.get(item)?.[0]).toMatchObject({ audioLanguage: "de" });
  }
  expect(enriched.get(nullItem)).toEqual([nullItem]);
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("handles deterministic YoutubeResolutionError with negative cooldown and without warn log spam", async () => {
  const { YoutubeResolutionError } = await import("./youtube/resolve");
  const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
  try {
    const failingYoutubeModule: SourceModule = {
      id: "youtube",
      displayName: "YouTube",
      name: "YouTube",
      description: "Test YouTube module",
      supportsStreaming: true,
      enrichmentProfile: DEFAULT_SUBPROCESS_ENRICHMENT_PROFILE,
      enabledSettingKey: "provider.youtube.enabled",
      providerCard: {
        id: "youtube",
        name: "YouTube",
        country: "DE",
        capabilities: {
          supportsHls: false,
          supportsDirectDownload: true,
          requiresProxy: false,
          hasOfficialApi: false,
        },
      },
      matches: (item) => item.sourceProviderId === "youtube" || Boolean(item.sourceRef),
      async enrich() {
        throw new YoutubeResolutionError();
      },
      async isEnabled() {
        return true;
      },
      async getStatus() {
        return { enabled: true, healthy: true };
      },
    };
    const ytItem = makeItem({
      channel: "YouTube",
      sourceProviderId: "youtube",
      url_website: "https://www.youtube.com/watch?v=unconf00001",
      url_video: "",
      url_video_hd: "",
      url_video_low: "",
      sourceRef: {
        version: 1,
        family: "youtube",
        videoId: "unconf00001",
        channelId: "UC" + "z".repeat(22),
        mappingRevision: "b".repeat(64),
        programme: { kind: "movie", targetId: 99 },
        originalTitle: "Unconfirmed Video",
      },
    });

    const map = await enrichSourceAudio([ytItem], new HttpRequestBudget(8, 10_000), {
      modules: [failingYoutubeModule],
    });
    expect(map.get(ytItem)).toEqual([ytItem]);
    expect(isInNegativeCooldown(urlIdentityHash(ytItem.url_website))).toBe(true);
    expect(
      warnSpy.mock.calls.some((call) => call[1] === "Isolated source enrichment failure")
    ).toBe(false);
    expect(debugSpy).toHaveBeenCalledWith(
      "Sources",
      "YouTube media unconfirmed during enrichment",
      expect.objectContaining({
        sourceModule: "youtube",
        videoId: "unconf00001",
        errorName: "YoutubeResolutionError",
      })
    );

    // Transient yt-dlp/proxy/network errors (YoutubeMetadataError) MUST stay at warn level
    // and must NOT enter the deterministic YoutubeResolutionError debug/unavailable branch.
    const { YoutubeMetadataError } = await import("./youtube/metadata");
    const transientYoutubeModule: SourceModule = {
      ...failingYoutubeModule,
      async enrich() {
        throw new YoutubeMetadataError("process");
      },
    };
    const transientItem = makeItem({
      channel: "YouTube",
      sourceProviderId: "youtube",
      url_website: "https://www.youtube.com/watch?v=trans000002",
      url_video: "",
      url_video_hd: "",
      url_video_low: "",
      sourceRef: {
        version: 1,
        family: "youtube",
        videoId: "trans000002",
        channelId: "UC" + "z".repeat(22),
        mappingRevision: "b".repeat(64),
        programme: { kind: "movie", targetId: 100 },
        originalTitle: "Transient Video",
      },
    });
    const transientMap = await enrichSourceAudio(
      [transientItem],
      new HttpRequestBudget(8, 10_000),
      {
        modules: [transientYoutubeModule],
      }
    );
    expect(transientMap.get(transientItem)).toEqual([transientItem]);
    expect(warnSpy).toHaveBeenCalledWith(
      "Sources",
      "Isolated source enrichment failure",
      expect.objectContaining({
        sourceModule: "youtube",
        videoId: "trans000002",
      })
    );
  } finally {
    warnSpy.mockRestore();
    debugSpy.mockRestore();
  }
});

it("blocks private/loopback MP4 probes and fails closed on DNS rebinding for MP4 and HLS fetches (P1.2)", async () => {
  expect(isProbeableMp4("https://127.0.0.1/123456-000-A_foo.mp4")).toBe(false);
  expect(isProbeableMp4("https://10.0.0.5/123456-000-A_foo.mp4")).toBe(false);
  expect(isProbeableMp4("https://arte-cmafhls.akamaized.net/123456-000-A_foo.mp4")).toBe(true);

  const fetchSpy = vi.fn(() => {
    throw new Error("fetch must never run when DNS resolves to private/link-local address");
  });
  vi.stubGlobal("fetch", fetchSpy);

  setHostLookupImplementationForTests(async () => [{ address: "169.254.169.254", family: 4 }]);
  await expect(
    probeMp4MediaFacts(
      "https://rodlzdf-a.akamaihd.net/none/zdf/26/01/rebinding-test.mp4",
      new HttpRequestBudget(4, 5_000)
    )
  ).rejects.toThrow(/Blocked private or loopback target/);
  expect(fetchSpy).not.toHaveBeenCalled();

  const lookupSpy = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
  setHostLookupImplementationForTests(lookupSpy);
  const arteItem = makeItem({
    channel: "ARTE.DE",
    url_video: "https://arte-cdn.example.invalid/hls/123456-000-A.m3u8",
  });
  await expect(
    arteSource.enrich(arteItem, {
      budget: new HttpRequestBudget(4, 5_000),
    })
  ).rejects.toThrow(/Blocked private or loopback target/);
  expect(lookupSpy).toHaveBeenCalledWith("arte-cdn.example.invalid");
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("logs warn on getStoredEnrichment DB failure while propagating errors in getStoredEnrichments (P4.2)", async () => {
  const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
  try {
    prismaSourceEnrichmentMock.findUnique.mockRejectedValueOnce(new Error("transient read fail"));
    expect(await getStoredEnrichment("https://cdn.example.invalid/a.mp4")).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(
      "Sources",
      "Failed to read SourceEnrichment row",
      expect.objectContaining({ message: "transient read fail" })
    );

    prismaSourceEnrichmentMock.findMany.mockRejectedValueOnce(new Error("batch read boom"));
    await expect(getStoredEnrichments(["https://cdn.example.invalid/a.mp4"])).rejects.toThrow(
      "batch read boom"
    );
  } finally {
    warnSpy.mockRestore();
  }
});

it("enriches ARTE progressive MP4 with rights/geo/dual-audio, resolves FR OV HLS without throwing, parses HLS CHANNELS, and supports generic HLS/MP4 (Welle 1 P2)", async () => {
  // 1. HLS CHANNELS attribute parsing (stereo & 5.1 / JOC)
  const channelsManifest = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch 5.1",DEFAULT=YES,CHANNELS="6/JOC",URI="https://cdn.example.invalid/de-51.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",DEFAULT=NO,CHANNELS="2",URI="https://cdn.example.invalid/en-20.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud"
https://cdn.example.invalid/v1080.m3u8
`;
  const parsedChannels = parseHlsMasterManifest(
    channelsManifest,
    "https://cdn.example.invalid/master.m3u8"
  );
  expect(parsedChannels.audioTracks.map((t) => t.channels)).toEqual([6, 2]);

  // 2. ARTE enrichment & resolveStream agree on exact same fallback track (otherStandard > germanAd) (P1.5)
  const frMaster =
    "https://manifest-arte.akamaized.net/api/manifest/v1/Generate/fr/007577-000-F.m3u8";
  const frAdManifest = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch AD",DEFAULT=NO,CHARACTERISTICS="tv.arte.audio.version.vaaud-deu,public.accessibility.describes-video",URI="https://media.arte-edge.example/de-ad.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="fr",NAME="Français (OV)",DEFAULT=YES,CHARACTERISTICS="tv.arte.audio.version.vof-fra",URI="https://media.arte-edge.example/fr-vof.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080,AUDIO="aud"
https://media.arte-edge.example/video-fr.m3u8
`;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () => new Response(frAdManifest, { status: 200 }))
  );
  const enrichedFr = await arteSource.enrich(
    makeItem({
      channel: "ARTE.FR",
      url_website: "",
      url_video_hd: frMaster,
      url_video: "",
      url_video_low: "",
    }),
    { budget: new HttpRequestBudget(4, 5_000) }
  );
  const resolvedFr = await arteSource.resolveStream!(frMaster, {
    budget: new HttpRequestBudget(4, 5_000),
  });
  expect(enrichedFr).toMatchObject({
    audioLanguage: "fr",
    originalVersion: true,
    audioDescription: false,
  });
  expect(resolvedFr).toMatchObject({
    videoUrl: "https://media.arte-edge.example/video-fr.m3u8",
    audioUrl: "https://media.arte-edge.example/fr-vof.m3u8",
    language: "fr",
    originalVersion: true,
  });

  // 3. ARTE progressive MP4 uses website locale (/fr/), ignores VOEU ("mul") & VF dubs, attaches smallest genuine VO* MP4
  const deProg = "https://cdn.arte-provider.example/am/123456-001-A_SQ_0_VA-STA_1_MP4-2200.mp4";
  const mulProg = "https://cdn.arte-provider.example/am/123456-001-A_LQ_0_VOEU_1_MP4-300.mp4";
  const vfDubProg = "https://cdn.arte-provider.example/am/123456-001-A_LQ_0_VF_1_MP4-400.mp4";
  const frOvProg = "https://cdn.arte-provider.example/am/123456-001-A_MQ_0_VOF-STA_1_MP4-800.mp4";
  const requestedUrls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input) => {
      const target = String(input);
      requestedUrls.push(target);
      if (target.includes("api.arte.tv/api/player/v2/config/fr/123456-001-A")) {
        return Response.json({
          data: {
            attributes: {
              rights: { begin: "2020-01-01T00:00:00Z", end: "2099-06-01T00:00:00Z" },
              metadata: {
                providerId: "123456-001-A",
                title: "Arte Film",
                link: { url: "https://www.arte.tv/fr/videos/123456-001-A/arte-film/" },
                duration: { seconds: 5400 },
              },
              streams: [
                {
                  protocol: "HTTPS",
                  url: deProg,
                  width: 1920,
                  height: 1080,
                  versions: [{ eStat: { ml5: "VA-STA" } }],
                },
                {
                  protocol: "HTTPS",
                  url: mulProg,
                  width: 320,
                  height: 180,
                  versions: [{ eStat: { ml5: "VOEU" } }],
                },
                {
                  protocol: "HTTPS",
                  url: vfDubProg,
                  width: 480,
                  height: 270,
                  versions: [{ eStat: { ml5: "VF" } }],
                },
                {
                  protocol: "HTTPS",
                  url: frOvProg,
                  width: 720,
                  height: 406,
                  versions: [{ eStat: { ml5: "VOF-STA" } }],
                },
              ],
            },
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    })
  );
  const arteMp4Facts = await arteSource.enrich(
    makeItem({
      channel: "ARTE.FR",
      url_website: "https://www.arte.tv/fr/videos/123456-001-A/arte-film/",
      url_video_hd: deProg,
      url_video: "",
      url_video_low: "",
    }),
    { budget: new HttpRequestBudget(6, 5_000) }
  );
  expect(requestedUrls[0]).toBe("https://api.arte.tv/api/player/v2/config/fr/123456-001-A");
  expect(arteMp4Facts).toMatchObject({
    sourceModule: "arte",
    audioLanguage: "de",
    status: "ok",
    audioTracks: [
      {
        language: "fra",
        kind: "original",
        url: frOvProg,
      },
    ],
  });
  expect(arteMp4Facts?.availableUntil?.toISOString()).toBe("2099-06-01T00:00:00.000Z");

  // 3b. Geoblocked ARTE item MUST return [] through arteSource.enrichRenditions (P1.1)
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        data: {
          attributes: {
            restriction: { geoblocking: { restrictedArea: true } },
            rights: { begin: "2020-01-01T00:00:00Z", end: "2099-06-01T00:00:00Z" },
            metadata: {
              providerId: "123456-001-A",
              title: "Arte Film",
              link: { url: "https://www.arte.tv/fr/videos/123456-001-A/arte-film/" },
              duration: { seconds: 5400 },
            },
            streams: [
              {
                protocol: "HTTPS",
                url: deProg,
                width: 1920,
                height: 1080,
                versions: [{ eStat: { ml5: "VA-STA" } }],
              },
            ],
          },
        },
      })
    )
  );
  let arteUnavailable: unknown = null;
  const geoRenditions = await arteSource.enrichRenditions!(
    makeItem({
      channel: "ARTE.FR",
      url_website: "https://www.arte.tv/fr/videos/123456-001-A/arte-film/",
      url_video_hd: deProg,
      url_video: "",
      url_video_low: "",
    }),
    {
      budget: new HttpRequestBudget(6, 5_000),
      onUnavailableFacts: (facts) => {
        arteUnavailable = facts;
      },
    }
  );
  expect(geoRenditions).toEqual([]);
  expect(arteUnavailable).toMatchObject({ sourceModule: "arte", status: "unavailable" });

  // 4. Generic source falls through failing MP4 to HLS, resolves secondaryAudio when stored as generic, and rejects empty dimensionless HLS
  const kikaHls = "https://kika-cdn.example.invalid/vod/sendung/master.m3u8";
  const kikaManifest = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch",DEFAULT=YES,URI="https://kika-cdn.example.invalid/vod/sendung/de.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="Originalton",DEFAULT=NO,URI="https://kika-cdn.example.invalid/vod/sendung/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="de",NAME="Deutsch",URI="https://kika-cdn.example.invalid/vod/sendung/sub-de.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=3200000,RESOLUTION=1280x720,AUDIO="aud",SUBTITLES="subs"
https://kika-cdn.example.invalid/vod/sendung/v720.m3u8
`;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input) => {
      const target = String(input);
      if (target === kikaHls) return new Response(kikaManifest, { status: 200 });
      return new Response("Not Found", { status: 404 });
    })
  );
  const kikaFacts = await genericSource.enrich(
    makeItem({
      channel: "KiKA",
      url_video_hd: "https://kika-cdn.example.invalid/vod/sendung/broken.mp4",
      url_video: kikaHls,
      url_video_low: "",
    }),
    { budget: new HttpRequestBudget(6, 5_000) }
  );
  expect(kikaFacts).toMatchObject({
    sourceModule: "generic",
    audioLanguage: "de",
    width: 1280,
    height: 720,
    subtitleLanguages: ["de"],
    subtitleTracks: [
      {
        url: "https://kika-cdn.example.invalid/vod/sendung/sub-de.m3u8",
        language: "deu",
        format: "hls",
      },
    ],
    status: "ok",
  });

  // genericSource.resolveStream returns null when unstored or owned by another module, and resolves secondaryAudio when stored as generic ok
  prismaSourceEnrichmentMock.findUnique.mockResolvedValueOnce(null);
  expect(
    await genericSource.resolveStream!(kikaHls, { budget: new HttpRequestBudget(4, 5_000) })
  ).toBeNull();
  prismaSourceEnrichmentMock.findUnique.mockResolvedValueOnce({
    urlHash: urlIdentityHash(kikaHls),
    sourceModule: "generic",
    audioLanguage: "de",
    subtitleLanguage: "de",
    originalVersion: false,
    audioDescription: false,
    signLanguage: false,
    clearSpeech: false,
    width: 1280,
    height: 720,
    availableUntil: null,
    extraJson: null,
    status: "ok",
    enrichedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  });
  const resolvedGeneric = await genericSource.resolveStream!(kikaHls, {
    budget: new HttpRequestBudget(4, 5_000),
  });
  expect(resolvedGeneric).toMatchObject({
    videoUrl: "https://kika-cdn.example.invalid/vod/sendung/v720.m3u8",
    audioUrl: "https://kika-cdn.example.invalid/vod/sendung/de.m3u8",
    language: "de",
    secondaryAudio: {
      url: "https://kika-cdn.example.invalid/vod/sendung/en.m3u8",
      language: "eng",
      title: "Originalton",
    },
  });

  // Dimensionless generic HLS manifest without audio/subtitles must never emit empty status: "ok" (P2.4)
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000\nhttps://kika-cdn.example.invalid/v.m3u8\n`,
          { status: 200 }
        )
    )
  );
  expect(
    await genericSource.enrich(
      makeItem({ channel: "KiKA", url_video_hd: kikaHls, url_video: "", url_video_low: "" }),
      { budget: new HttpRequestBudget(4, 5_000) }
    )
  ).toBeNull();
});
