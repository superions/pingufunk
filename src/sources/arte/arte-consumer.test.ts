import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseNewznabXml } from "@/lib/xml";
import { NextRequest } from "next/server";
import type { ApiResultItem, TvdbData, Ruleset } from "@/types";
import { MatchingStrategy } from "@/types";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { arteLocaleFromWebsite, arteSource, parseArteProgressiveEdition } from "./index";

const fixtures = vi.hoisted(() => ({
  shows: new Map<number, TvdbData>(),
  rules: [] as Ruleset[],
  languagePolicy: {
    includeOriginalAudio: false,
    includeGermanSubtitleOnly: false,
    includeAudioDescription: false,
    includeSignLanguage: false,
    includeClearSpeech: true,
    includeUnverifiedLegacy: false,
  },
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    arrSeries: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
    sourceEnrichment: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      upsert: vi.fn(async () => ({})),
    },
  },
}));
vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn(async (key: string) => (key === "download.quality" ? "720p" : null)),
  getCredentialSetting: vi.fn(async () => null),
  getMinDurationSeconds: vi.fn(async () => 300),
  getConfiguredLanguagePolicy: vi.fn(async () => fixtures.languagePolicy),
}));
vi.mock("@/matching/rulesets", () => ({
  ensureRulesetsLoaded: vi.fn(async () => {}),
  getRulesetContext: () => "arte-fixture",
  getRulesetsForTopic: () => fixtures.rules,
  getRulesetsForTopicAndTvdbId: (_topic: string, id: number) =>
    fixtures.rules.filter((rule) => rule.media.media_tvdbId === id),
  getAllTopics: () => ["Fernsehfilme und Serien - Serien"],
  getOrGenerateRulesetForShow: vi.fn(async () => null),
}));
vi.mock("@/metadata", () => ({
  getBaseSeriesMetadata: vi.fn(async (id: number) => fixtures.shows.get(id) ?? null),
  getBaseSeriesForRss: vi.fn(async (id: number) => fixtures.shows.get(id) ?? null),
  resolveSeries: vi.fn(async (input: { tvdbId?: number }) =>
    input.tvdbId ? (fixtures.shows.get(input.tvdbId) ?? null) : null
  ),
}));
vi.mock("@/metadata/category", () => ({ getCategoriesForTopics: vi.fn(async () => new Map()) }));
import { fetchSearchResultsById, fetchSearchResultsForRssSync } from "@/protocol/newznab/mediathek";
import { GET as getNzb } from "@/app/api/newznab/fake_nzb_download/route";
import { withReleaseSigningKey } from "@/lib/indexer-url";
import {
  clearReleaseSigningKeyCache,
  createInMemoryReleaseSigningKeyStore,
  getReleaseSigningKey,
  setReleaseSigningKeyStoreForTests,
} from "@/lib/release-signing-key";
import { parseNzbContent } from "@/protocol/nzb-release";

const topic = "Fernsehfilme und Serien - Serien";
function makeShow(id: number, name: string): TvdbData {
  return {
    id,
    name,
    germanName: null,
    aliases: [],
    episodes: [
      { name: "First episode", seasonNumber: 1, episodeNumber: 1, runtime: 40, aired: null },
    ],
  };
}
function makeItem(name: string, id: string, edition: string): ApiResultItem {
  return {
    channel: "ARTE",
    topic,
    title: `${name} S01E01`,
    description: "",
    duration: 2400,
    size: 5,
    filmlisteTimestamp: 1,
    url_website: `https://www.arte.tv/fr/videos/${id}/fixture/`,
    url_video: `https://fixture.akamaized.net/${id}-${edition}.mp4`,
    url_video_hd: "",
    url_video_low: "",
  };
}
function player(show: TvdbData, id: string) {
  return {
    data: {
      attributes: {
        rights: { begin: "2020-01-01T00:00:00Z", end: "2099-01-01T00:00:00Z" },
        metadata: {
          providerId: id,
          title: show.name,
          subtitle: "S01E01",
          link: { url: `https://www.arte.tv/de/videos/${id}/fixture/` },
          duration: { seconds: 2400 },
        },
        streams: [
          {
            protocol: "HTTPS",
            url: `https://fixture.akamaized.net/${id}-de.mp4?sig=current`,
            versions: [{ eStat: { ml5: "VA" } }],
          },
        ],
      },
    },
  };
}
beforeEach(() => {
  fixtures.languagePolicy = { ...DEFAULT_LANGUAGE_POLICY };
  setReleaseSigningKeyStoreForTests(createInMemoryReleaseSigningKeyStore());
  clearReleaseSigningKeyCache();
  fixtures.shows.clear();
  fixtures.rules = [];
  for (const show of [makeShow(42, "Nordfall"), makeShow(43, "Suedfall")]) {
    fixtures.shows.set(show.id, show);
    fixtures.rules.push({
      id: show.id,
      mediaId: show.id,
      topic,
      priority: 0,
      filters: "[]",
      titleRegexRules: "[]",
      seasonRegex: "S(\\d+)",
      episodeRegex: "E(\\d+)",
      matchingStrategy: MatchingStrategy.SeasonAndEpisodeNumber,
      media: {
        media_id: show.id,
        media_name: show.name,
        media_type: "show",
        media_tvdbId: show.id,
        media_tmdbId: null,
        media_imdbId: null,
      },
    });
  }
});
afterEach(() => {
  setReleaseSigningKeyStoreForTests(null);
  clearReleaseSigningKeyCache();
  setHostLookupImplementationForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe("ARTE editions through the actual RSS and NZB owners", () => {
  it("keeps two series in one topic distinct and forwards the fresh German URL through NZB", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (String(url).includes("/config/")) {
        const id = String(url).split("/").at(-1)!;
        return Response.json(player(fixtures.shows.get(id === "123456-001-A" ? 42 : 43)!, id));
      }
      const body = JSON.parse(String(init?.body));
      const title = body.queries?.[0]?.query;
      const rows = title
        ? [makeItem(title, title === "Nordfall" ? "123456-001-A" : "654321-001-A", "de")]
        : [makeItem("Suedfall", "654321-001-A", "fr"), makeItem("Nordfall", "123456-001-A", "fr")];
      return Response.json({ result: { results: rows } });
    });
    vi.stubGlobal("fetch", fetch);
    const signingKey = await getReleaseSigningKey();
    const xml = await withReleaseSigningKey(signingKey, () => fetchSearchResultsForRssSync(50, 0));
    expect(xml).toContain('total="2"');
    const parsed = parseNewznabXml(xml);
    const rssItems = parsed.rss.channel.item ?? [];
    const north = rssItems.find((item) => item.title.startsWith("Nordfall."))!;
    const south = rssItems.find((item) => item.title.startsWith("Suedfall."))!;
    expect(north.title).toContain("GERMAN");
    expect(north["newznab:attr"]).toContainEqual({ "@_name": "tvdbid", "@_value": "42" });
    expect(south["newznab:attr"]).toContainEqual({ "@_name": "tvdbid", "@_value": "43" });
    const nzb = await getNzb(
      new NextRequest(new URL(north.enclosure["@_url"], "http://localhost"))
    );
    expect(nzb.status).toBe(200);
    expect(parseNzbContent(await nzb.text())?.url).toBe(
      "https://fixture.akamaized.net/123456-001-A-de.mp4?sig=current"
    );
    expect(fetch).toHaveBeenCalledTimes(5);
  });
  it("isolates a failing supplementary edition lookup and still publishes healthy ARTE editions", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (url, init) => {
        if (String(url).includes("/config/"))
          return Response.json(player(fixtures.shows.get(42)!, "123456-001-A"));
        const body = JSON.parse(String(init?.body));
        if (body.queries?.[0]?.fields?.[0] === "title")
          return new Response("Unavailable", { status: 403 });
        return Response.json({ result: { results: [makeItem("Nordfall", "123456-001-A", "fr")] } });
      })
    );
    const signingKey = await getReleaseSigningKey();
    const xml = await withReleaseSigningKey(signingKey, () =>
      fetchSearchResultsById(
        fixtures.shows.get(42)!,
        { query: null, tvdbId: 42, season: "1", episode: "1" },
        50,
        0,
        new HttpRequestBudget()
      )
    );
    expect(xml).toContain('total="1"');
    expect(xml).toContain("Nordfall.S01E01.First.episode.GERMAN.");
  });

  it("populates availableUntil from ARTE Player v2 on HLS items and preserves HLS facts when Player v2 fails (P2.5)", async () => {
    setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
    const hlsUrl = "https://arte-hls.example.invalid/hls/123456-001-A.m3u8";
    const hlsManifest = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="de",NAME="Deutsch",DEFAULT=YES,URI="https://arte-hls.example.invalid/audio-de.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1920x1080,AUDIO="aud"
https://arte-hls.example.invalid/video-1080.m3u8
`;
    const hlsItem: ApiResultItem = {
      channel: "ARTE.DE",
      topic: "Dokumentation",
      title: "Nordsee",
      description: "",
      filmlisteTimestamp: 1_760_000_000,
      duration: 2700,
      size: 0,
      url_website: "https://www.arte.tv/de/videos/123456-001-A/nordsee/",
      url_video: hlsUrl,
      url_video_hd: "",
      url_video_low: "",
    };

    // 1. Healthy Player v2 rights -> populates availableUntil and sourceAvailability alongside HLS facts.
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const target = String(input);
        if (target === hlsUrl) return new Response(hlsManifest, { status: 200 });
        if (target === "https://api.arte.tv/api/player/v2/config/de/123456-001-A") {
          return Response.json(player(fixtures.shows.get(42)!, "123456-001-A"));
        }
        throw new Error(`Unexpected URL: ${target}`);
      })
    );
    const enriched = await arteSource.enrich(hlsItem, { budget: new HttpRequestBudget(6, 5_000) });
    expect(enriched).toMatchObject({
      sourceModule: "arte",
      audioLanguage: "de",
      width: 1920,
      height: 1080,
      status: "ok",
    });
    expect(enriched?.availableUntil?.toISOString()).toBe("2099-01-01T00:00:00.000Z");
    expect(enriched?.sourceAvailability).toMatchObject({
      state: "declared_rights",
      provenance: "arte_player",
    });

    // 2. Player v2 HTTP 500 -> error-isolated, all verified HLS facts remain intact.
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const target = String(input);
        if (target === hlsUrl) return new Response(hlsManifest, { status: 200 });
        if (target === "https://api.arte.tv/api/player/v2/config/de/123456-001-A") {
          return new Response("upstream error", { status: 500 });
        }
        throw new Error(`Unexpected URL: ${target}`);
      })
    );
    const degraded = await arteSource.enrich(hlsItem, { budget: new HttpRequestBudget(6, 5_000) });
    expect(degraded).toMatchObject({
      sourceModule: "arte",
      audioLanguage: "de",
      width: 1920,
      height: 1080,
      status: "ok",
    });
    expect(degraded?.availableUntil).toBeUndefined();
  });

  it("enriches progressive ARTE MP4s with availableUntil & multi-slot split, honors dynamic locale, geoblock -> unavailable, DGS/LSF, and policy-aware VOF resolveStream (R5.1b)", async () => {
    setHostLookupImplementationForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
    expect(arteLocaleFromWebsite("https://www.arte.tv/fr/videos/123456-001-A/film/")).toBe("fr");
    expect(arteLocaleFromWebsite("https://www.arte.tv/pl/videos/123456-001-A/film/")).toBe("pl");
    expect(arteLocaleFromWebsite("https://www.arte.tv/xx/videos/123456-001-A/film/")).toBe("de");
    expect(
      parseArteProgressiveEdition(
        "https://cdn.arte.example/am/123456-001-A_SQ_0_VALSF_1_MP4-2200.mp4",
        "123456-001-A"
      )
    ).toMatchObject({ audioLanguage: "de", signLanguage: true });

    const deMp4 = "https://cdn.arte.example/am/123456-001-A_SQ_0_VA_1_MP4-2200.mp4";
    const frMp4 = "https://cdn.arte.example/am/123456-001-A_SQ_0_VOF-STA_1_MP4-2200.mp4";
    const seenUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const target = String(input);
        seenUrls.push(target);
        if (target === "https://api.arte.tv/api/player/v2/config/fr/123456-001-A") {
          return Response.json(player(fixtures.shows.get(42)!, "123456-001-A"));
        }
        return new Response("not found", { status: 404 });
      })
    );

    const mp4Facts = await arteSource.enrich(
      {
        channel: "ARTE.FR",
        topic: "Film",
        title: "Nordfall",
        description: "",
        duration: 2400,
        size: 0,
        filmlisteTimestamp: 1_760_000_000,
        url_website: "https://www.arte.tv/fr/videos/123456-001-A/nordfall/",
        url_video_hd: deMp4,
        url_video: "",
        url_video_low: "",
      },
      { budget: new HttpRequestBudget(6, 5_000) }
    );
    expect(seenUrls).toContain("https://api.arte.tv/api/player/v2/config/fr/123456-001-A");
    expect(mp4Facts?.availableUntil?.toISOString()).toBe("2099-01-01T00:00:00.000Z");

    // Multi-slot progressive MP4 splits VA (de) and VOF-STA (fr) into separate items
    const multiExpanded = await arteSource.enrichRenditions!(
      {
        channel: "ARTE.FR",
        topic: "Film",
        title: "Nordfall",
        description: "",
        duration: 2400,
        size: 0,
        filmlisteTimestamp: 1_760_000_000,
        url_website: "https://www.arte.tv/fr/videos/123456-001-A/nordfall/",
        url_video_hd: deMp4,
        url_video: frMp4,
        url_video_low: "",
      },
      { budget: new HttpRequestBudget(6, 5_000) }
    );
    expect(multiExpanded).toHaveLength(2);
    expect(multiExpanded![0]).toMatchObject({ url_video_hd: deMp4, audioLanguage: "de" });
    expect(multiExpanded![1]).toMatchObject({
      url_video: frMp4,
      audioLanguage: "fr",
      originalVersion: true,
    });

    // Geoblocked Player v2 response -> status: "unavailable"
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({
          data: {
            attributes: {
              ...player(fixtures.shows.get(42)!, "123456-001-A").data.attributes,
              restriction: { geoblocking: { restrictedArea: true } },
            },
          },
        })
      )
    );
    const geoFacts = await arteSource.enrich(
      {
        channel: "ARTE.DE",
        topic: "Film",
        title: "Geoblocked",
        description: "",
        duration: 2400,
        size: 0,
        filmlisteTimestamp: 1_760_000_000,
        url_website: "https://www.arte.tv/de/videos/123456-001-A/geoblocked/",
        url_video_hd: deMp4,
        url_video: "",
        url_video_low: "",
      },
      { budget: new HttpRequestBudget(6, 5_000) }
    );
    expect(geoFacts?.status).toBe("unavailable");

    // Policy-aware resolveStream: rejects VOF under DEFAULT_LANGUAGE_POLICY, resolves VOF when includeOriginalAudio=true
    const vofMaster =
      "https://manifest-arte.akamaized.net/api/manifest/v1/Generate/fr/123456-001-A.m3u8";
    const vofManifest = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="fr",NAME="Français (OV)",DEFAULT=YES,CHARACTERISTICS="tv.arte.audio.version.vof-fra",URI="https://media.arte.example/fr-vof.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",LANGUAGE="de",NAME="Deutsch",URI="https://media.arte.example/sub-de.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",LANGUAGE="en",NAME="English",URI="https://media.arte.example/sub-en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="sub"
https://media.arte.example/video-1080.m3u8
`;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => new Response(vofManifest, { status: 200 }))
    );

    await expect(
      arteSource.resolveStream!(vofMaster, { budget: new HttpRequestBudget(4, 5_000) })
    ).rejects.toThrow("German standard audio unavailable");

    fixtures.languagePolicy = { ...DEFAULT_LANGUAGE_POLICY, includeOriginalAudio: true };
    const vofResolved = await arteSource.resolveStream!(vofMaster, {
      budget: new HttpRequestBudget(4, 5_000),
    });
    expect(vofResolved).toMatchObject({
      videoUrl: "https://media.arte.example/video-1080.m3u8",
      audioUrl: "https://media.arte.example/fr-vof.m3u8",
      language: "fr",
      originalVersion: true,
    });
    expect(vofResolved?.subtitleTracks?.map((t) => t.language)).toEqual(["deu", "eng"]);
  });
});
