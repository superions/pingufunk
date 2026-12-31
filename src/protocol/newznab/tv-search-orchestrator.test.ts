import { beforeEach, describe, expect, it, vi } from "vitest";
import { MatchingStrategy, type ApiResultItem, type Ruleset, type TvdbData } from "@/types";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { withDecisionDiagnostics } from "@/lib/decision-diagnostics-runtime";

const mocks = vi.hoisted(() => ({
  queryContent: vi.fn(),
  enrichTvCandidates: vi.fn(),
  enrichTvMatches: vi.fn(),
  ensureRulesetsLoaded: vi.fn(),
  getAllTopics: vi.fn(() => [] as string[]),
  getRulesetsForTopic: vi.fn((): Ruleset[] => []),
  getRulesetsForTopicAndTvdbId: vi.fn((): Ruleset[] => []),
  getOrGenerateRulesetForShow: vi.fn(async () => null),
}));

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn(async (key: string) => {
    if (key === "download.quality") return "720p";
    if (key === "matching.sonarr.tolerancePercent") return "10";
    return null;
  }),
  getMinDurationSeconds: vi.fn(async () => 300),
  getConfiguredLanguagePolicy: vi.fn(async () => DEFAULT_LANGUAGE_POLICY),
}));

vi.mock("@/orchestration/content-search", () => ({
  queryContent: mocks.queryContent,
  queryContentWindow: vi.fn(),
}));

vi.mock("@/sources/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/sources/registry")>();
  return {
    ...actual,
    enrichTvCandidates: mocks.enrichTvCandidates,
    enrichTvMatches: mocks.enrichTvMatches,
    enrichSourceAudio: vi.fn(async () => new Map()),
  };
});

vi.mock("@/matching/rulesets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/matching/rulesets")>();
  return {
    ...actual,
    ensureRulesetsLoaded: mocks.ensureRulesetsLoaded,
    getRulesetContext: () => "tv-search-test",
    getAllTopics: mocks.getAllTopics,
    getRulesetsForTopic: mocks.getRulesetsForTopic,
    getRulesetsForTopicAndTvdbId: mocks.getRulesetsForTopicAndTvdbId,
    getOrGenerateRulesetForShow: mocks.getOrGenerateRulesetForShow,
  };
});

vi.mock("@/catalogue/sync", () => ({
  onCatalogueSynced: vi.fn(),
}));

vi.mock("@/inventory/sync", () => ({
  onInventorySynced: vi.fn(),
}));

vi.mock("@/metadata", () => ({
  getBaseSeriesMetadata: vi.fn(async () => null),
  getBaseSeriesForRss: vi.fn(async () => null),
  resolveSeries: vi.fn(async () => null),
}));

import { getBaseSeriesMetadata } from "@/metadata";
import { clearTvSearchPageSnapshots, fetchSearchResultsById } from "./tv-search-orchestrator";
import {
  applyRulesetFilters,
  matchSonarrEpisodes,
  matchesNeutralCoordinatePlausibility,
  matchesUnknownTvCandidate,
} from "@/matching/pipeline";

function makeItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "ARD",
    topic: "Tatort",
    title: "Unbekannter Titel",
    description: "",
    duration: 5300,
    size: 1_200_000_000,
    filmlisteTimestamp: 1_797_800_000,
    url_website: "https://www.ardmediathek.de/video/tatort/1",
    url_video: "https://cdn.example.invalid/tatort-720.mp4",
    url_video_hd: "",
    url_video_low: "",
    audioLanguage: "de",
    ...overrides,
  };
}

const tatortShow: TvdbData = {
  id: 83214,
  name: "Tatort",
  germanName: "Tatort",
  aliases: [],
  episodes: [
    {
      seasonNumber: 1985,
      episodeNumber: 4,
      name: "Stoever - 03 - Irren ist tödlich",
      aired: new Date("1985-04-14T18:15:00Z"),
      runtime: 90,
      metadataSource: "sonarr",
    },
    {
      seasonNumber: 2026,
      episodeNumber: 28,
      name: "Murot - 15 - Murot und das Gespenst",
      aired: new Date("2026-12-18T19:15:00Z"),
      runtime: 90,
      metadataSource: "sonarr",
    },
  ],
};

describe("TV ID search neutral candidate scoping, pagination cache, and O(1) episode matching", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearTvSearchPageSnapshots();
    mocks.getAllTopics.mockReturnValue([]);
    mocks.getRulesetsForTopic.mockReturnValue([]);
    mocks.getRulesetsForTopicAndTvdbId.mockReturnValue([]);
    mocks.getOrGenerateRulesetForShow.mockResolvedValue(null);
    mocks.enrichTvMatches.mockImplementation(async (matches) => matches);
    mocks.enrichTvCandidates.mockImplementation(async (items) => items);
  });

  it("enforces strict topic ownership in matchesUnknownTvCandidate (excludes cross-show documentaries, preserves dedicated and shared topics)", () => {
    const ctx = { query: null, tvdbId: 83214, season: "1985", episode: null };
    expect(
      matchesUnknownTvCandidate(
        makeItem({ topic: "ZDFinfo Doku", title: "Tatort Weißes Haus: Der Watergate-Skandal" }),
        ctx,
        tatortShow
      )
    ).toBe(false);
    expect(
      matchesUnknownTvCandidate(
        makeItem({ topic: "Die Nordreportage", title: "Tatort Supermarkt – Detektive im Einsatz" }),
        ctx,
        tatortShow
      )
    ).toBe(false);
    expect(
      matchesUnknownTvCandidate(
        makeItem({ topic: "NACHTCAFÉ", title: "Tatort Familie" }),
        ctx,
        tatortShow
      )
    ).toBe(false);
    expect(
      matchesUnknownTvCandidate(
        makeItem({ topic: "Tatort", title: "Unbekannter Titel" }),
        ctx,
        tatortShow
      )
    ).toBe(true);
    expect(
      matchesUnknownTvCandidate(
        makeItem({
          topic: "Fernsehfilme und Serien - Serien",
          title: "Tatort - Unbekannter Titel",
        }),
        ctx,
        tatortShow
      )
    ).toBe(true);
    // S3.1: Verified rule topics allow neutral candidates under that topic while still blocking unrelated topics
    expect(
      matchesUnknownTvCandidate(
        makeItem({ topic: "Maria Wern, Kripo Gotland", title: "Unnummerierte Folge" }),
        { query: null, tvdbId: 83172, season: "10", episode: null },
        { ...tatortShow, id: 83172, name: "Maria Wern", germanName: "Maria Wern" },
        ["Maria Wern, Kripo Gotland"]
      )
    ).toBe(true);
  });

  it("enforces Stage-3 runtime guard on manual SeasonAndEpisodeNumber rulesets (S3.1)", async () => {
    const { applyRulesetFilters } = await import("@/matching/series-rulesets");
    const mariaWernShow: TvdbData = {
      id: 83172,
      name: "Maria Wern",
      germanName: "Maria Wern",
      aliases: [],
      sonarrVerifiedCoordinates: ["8:1", "10:1", "10:2", "10:3", "10:4"],
      episodes: [
        {
          seasonNumber: 8,
          episodeNumber: 1,
          name: "Old Two-Parter",
          aired: new Date("2021-01-01T18:00:00Z"),
          runtime: 44,
          metadataSource: "sonarr",
        },
        {
          seasonNumber: 10,
          episodeNumber: 1,
          name: "English Ep 1",
          aired: new Date("2026-09-01T18:00:00Z"),
          runtime: 87,
          metadataSource: "sonarr",
        },
        {
          seasonNumber: 10,
          episodeNumber: 2,
          name: "English Ep 2",
          aired: new Date("2026-09-08T18:00:00Z"),
          runtime: 87,
          metadataSource: "sonarr",
        },
        {
          seasonNumber: 10,
          episodeNumber: 3,
          name: "English Ep 3",
          aired: new Date("2026-09-15T18:00:00Z"),
          runtime: null,
          metadataSource: "sonarr",
        },
        {
          seasonNumber: 10,
          episodeNumber: 4,
          name: "English Ep 4",
          aired: new Date("2026-09-22T18:00:00Z"),
          runtime: 0,
          metadataSource: "sonarr",
        },
      ],
    };
    const manualRuleset = {
      id: 999,
      mediaId: 83172,
      topic: "Maria Wern, Kripo Gotland",
      priority: 1,
      filters: "[]",
      titleRegexRules: "[]",
      seasonRegex: String.raw`\(S(\d{1,4})/E\d{1,4}\)`,
      episodeRegex: String.raw`\(S\d{1,4}/E(\d{1,4})\)`,
      matchingStrategy: "SeasonAndEpisodeNumber" as const,
      media: {
        media_id: 83172,
        media_name: "Maria Wern",
        media_type: "tv",
        media_tvdbId: 83172,
        media_tmdbId: 33804,
        media_imdbId: null,
      },
    };
    mocks.getAllTopics.mockReturnValue(["Maria Wern, Kripo Gotland"]);
    mocks.getRulesetsForTopic.mockReturnValue([manualRuleset] as never);
    mocks.getRulesetsForTopicAndTvdbId.mockReturnValue([manualRuleset] as never);

    // Call applyRulesetFilters WITHOUT ruleTopics (forcing Stage-3 ruleset path) as well as WITH
    // ruleTopics (testing both Stage-2 and Stage-3 duration enforcement).
    const candidates: ApiResultItem[] = [
      makeItem({
        topic: "Maria Wern, Kripo Gotland",
        title: "Blutsbande (S10/E01)",
        duration: 87 * 60,
        url_video: "https://cdn.example.invalid/mw-s10e01.mp4",
      }),
      makeItem({
        topic: "Maria Wern, Kripo Gotland",
        title: "Folge Zwei (S10/E02)",
        duration: 88 * 60,
        url_video: "https://cdn.example.invalid/mw-s10e02.mp4",
      }),
      makeItem({
        topic: "Maria Wern, Kripo Gotland",
        title: "Folge Drei (S10/E03)",
        duration: 88 * 60,
        url_video: "https://cdn.example.invalid/mw-s10e03.mp4",
      }),
      makeItem({
        topic: "Maria Wern, Kripo Gotland",
        title: "Folge Vier (S10/E04)",
        duration: 87 * 60,
        url_video: "https://cdn.example.invalid/mw-s10e04.mp4",
      }),
      // 88m feature film claiming S08/E01 (44m episode) -> MUST be rejected in Stage 2 AND Stage 3!
      makeItem({
        topic: "Maria Wern, Kripo Gotland",
        title: "Spielfilm-Cut (S08/E01)",
        duration: 88 * 60,
        url_video: "https://cdn.example.invalid/mw-s08e01-bad.mp4",
      }),
      // 44m half-length clip claiming S10/E03 (inferred 87m season) -> MUST be rejected in Stage 2 AND Stage 3!
      makeItem({
        topic: "Maria Wern, Kripo Gotland",
        title: "Kurzfassung (S10/E03)",
        duration: 44 * 60,
        url_video: "https://cdn.example.invalid/mw-s10e03-short.mp4",
      }),
    ];

    const stage3Only = await applyRulesetFilters(
      candidates,
      mariaWernShow,
      83172,
      new HttpRequestBudget(8),
      []
    );
    expect(
      stage3Only.matchedEpisodes.map(
        (m) =>
          `S${String(m.episode.seasonNumber).padStart(2, "0")}E${String(m.episode.episodeNumber).padStart(2, "0")}`
      )
    ).toEqual(["S10E01", "S10E02", "S10E03", "S10E04"]);

    const withStage2RuleTopics = await applyRulesetFilters(
      candidates,
      mariaWernShow,
      83172,
      new HttpRequestBudget(8),
      ["Maria Wern, Kripo Gotland"]
    );
    expect(
      withStage2RuleTopics.matchedEpisodes.map(
        (m) =>
          `S${String(m.episode.seasonNumber).padStart(2, "0")}E${String(m.episode.episodeNumber).padStart(2, "0")}`
      )
    ).toEqual(["S10E01", "S10E02", "S10E03", "S10E04"]);
  });

  it("filters contradicting years and short extras/clips from season neutral candidates while preserving mistitled full-length episodes", async () => {
    const ctx = { query: null, tvdbId: 83214, season: "1985", episode: null };
    const desired = [tatortShow.episodes[0]];

    expect(
      matchesNeutralCoordinatePlausibility(
        makeItem({ title: "Des anderen Last (2023)", duration: 5300 }),
        ctx,
        desired,
        300,
        10
      )
    ).toBe(false);
    expect(
      matchesNeutralCoordinatePlausibility(
        makeItem({ title: "Tatort-Jurist zum Fall", duration: 360 }),
        ctx,
        desired,
        300,
        10
      )
    ).toBe(false);
    expect(
      matchesNeutralCoordinatePlausibility(
        makeItem({ title: "Batic und Leitmayr sagen Servus", duration: 2666 }),
        ctx,
        desired,
        300,
        10
      )
    ).toBe(false);
    // Mistitled full-length episode (even with a 1984 production year) remains plausible.
    expect(
      matchesNeutralCoordinatePlausibility(
        makeItem({ title: "Unbekannter Krimi (1984)", duration: 5250 }),
        ctx,
        desired,
        300,
        10
      )
    ).toBe(true);
    // Mid-title numbers are not treated as contradicting release years.
    expect(
      matchesNeutralCoordinatePlausibility(
        makeItem({ title: "Reise ins Jahr 1999 zurück", duration: 5300 }),
        ctx,
        desired,
        300,
        10
      )
    ).toBe(true);

    // End-to-end season search: returns verified S1985E04 + plausible full-length neutral items
    // capped at 12, excludes wrong-topic docs, 2023 episodes, short clips, and AD duplicates.
    const extras = Array.from({ length: 20 }, (_, i) =>
      makeItem({
        topic: "Tatort",
        title: `Unbekannter Spielfilm ${i + 1}`,
        duration: 5300,
        url_video: `https://cdn.example.invalid/neutral-${i + 1}.mp4`,
      })
    );
    mocks.queryContent.mockResolvedValue([
      makeItem({
        topic: "Tatort",
        title: "Irren ist tödlich",
        duration: 5350,
        url_video: "https://cdn.example.invalid/s1985e04.mp4",
      }),
      makeItem({
        topic: "ZDFinfo Doku",
        title: "Tatort Weißes Haus",
        duration: 5300,
        url_video: "https://cdn.example.invalid/zdfinfo.mp4",
      }),
      makeItem({
        topic: "Tatort",
        title: "Des anderen Last (2023)",
        duration: 5300,
        url_video: "https://cdn.example.invalid/2023.mp4",
      }),
      makeItem({
        topic: "Tatort",
        title: "Tatort-Jurist Interview",
        duration: 420,
        url_video: "https://cdn.example.invalid/interview.mp4",
      }),
      makeItem({
        topic: "Tatort",
        title: "Unbekannter Spielfilm AD (Audiodeskription)",
        duration: 5300,
        url_video: "https://cdn.example.invalid/neutral-ad.mp4",
      }),
      ...extras,
    ]);

    const xml = await fetchSearchResultsById(tatortShow, ctx, 100, 0, new HttpRequestBudget(32));
    expect(xml).toContain("Tatort.S1985E04.");
    expect(xml).not.toContain("zdfinfo.mp4");
    expect(xml).not.toContain("2023.mp4");
    expect(xml).not.toContain("interview.mp4");
    expect(xml).not.toContain("neutral-ad.mp4");
    // Neutral candidates passed to enrichTvCandidates must be strictly capped at 12 (not 20).
    expect(mocks.enrichTvCandidates).toHaveBeenCalledTimes(1);
    expect(mocks.enrichTvCandidates.mock.calls[0][0]).toHaveLength(12);
    // getOrGenerateRulesetForShow is invoked at most once per search, never once per item.
    expect(mocks.getOrGenerateRulesetForShow).toHaveBeenCalledTimes(1);
  });

  it("skips neutral candidates when an exact episode search already has verified matches, but keeps them when 0 matches exist", async () => {
    mocks.queryContent.mockResolvedValue([
      makeItem({
        topic: "Tatort",
        title: "Murot und das Gespenst",
        duration: 5350,
        url_video: "https://cdn.example.invalid/murot.mp4",
      }),
      makeItem({
        topic: "Tatort",
        title: "Unbekannter Spielfilm",
        duration: 5300,
        url_video: "https://cdn.example.invalid/neutral.mp4",
      }),
    ]);

    // 1. Verified exact match for S2026E28 -> neutral items skipped completely.
    const matchedXml = await fetchSearchResultsById(
      tatortShow,
      { query: null, tvdbId: 83214, season: "2026", episode: "28" },
      100,
      0,
      new HttpRequestBudget(32)
    );
    expect(matchedXml).toContain("Tatort.S2026E28.");
    expect(matchedXml).not.toContain("neutral.mp4");
    expect(mocks.enrichTvCandidates).not.toHaveBeenCalled();

    // 2. No verified match for S1985E04 -> plausible neutral candidate still surfaced (neutral contract).
    mocks.queryContent.mockResolvedValue([
      makeItem({
        topic: "Tatort",
        title: "Abweichender Mediathek-Titel",
        duration: 5300,
        url_video: "https://cdn.example.invalid/mistitled.mp4",
      }),
    ]);
    const fallbackXml = await fetchSearchResultsById(
      tatortShow,
      { query: null, tvdbId: 83214, season: "1985", episode: "4" },
      100,
      0,
      new HttpRequestBudget(32)
    );
    expect(fallbackXml).toContain('total="1"');
    expect(fallbackXml).toContain("mistitled.mp4");
    expect(fallbackXml).not.toMatch(/name="(?:tvdbid|season|episode)"|S1985E04/);
  });

  it("serves offset > 0 pages from the 60s TV search snapshot without re-querying providers and invalidates on clearTvSearchPageSnapshots()", async () => {
    mocks.queryContent.mockResolvedValue([
      makeItem({
        topic: "Tatort",
        title: "Irren ist tödlich",
        duration: 5350,
        url_video: "https://cdn.example.invalid/s1985e04.mp4",
      }),
      makeItem({
        topic: "Tatort",
        title: "Unbekannter Titel A",
        duration: 5300,
        url_video: "https://cdn.example.invalid/neutral-a.mp4",
      }),
      makeItem({
        topic: "Tatort",
        title: "Unbekannter Titel B",
        duration: 5300,
        url_video: "https://cdn.example.invalid/neutral-b.mp4",
      }),
    ]);

    const ctx = { query: null, tvdbId: 83214, season: "1985", episode: null };
    const page0 = await fetchSearchResultsById(tatortShow, ctx, 2, 0, new HttpRequestBudget(32));
    expect(page0).toContain('offset="0" total="4"');
    const callsAfterPage0 = mocks.queryContent.mock.calls.length;

    const page1 = await fetchSearchResultsById(tatortShow, ctx, 2, 2, new HttpRequestBudget(32));
    expect(page1).toContain('offset="2" total="4"');
    expect(mocks.queryContent).toHaveBeenCalledTimes(callsAfterPage0);

    clearTvSearchPageSnapshots();
    await fetchSearchResultsById(tatortShow, ctx, 2, 2, new HttpRequestBudget(32));
    expect(mocks.queryContent.mock.calls.length).toBeGreaterThan(callsAfterPage0);
  });

  it("matches large 1,500-episode series in O(1) per candidate without event-loop stalls while preserving exact diagnostics", async () => {
    const bigShow: TvdbData = {
      id: 83214,
      name: "Tatort",
      germanName: "Tatort",
      aliases: [],
      episodes: Array.from({ length: 1500 }, (_, i) => ({
        seasonNumber: 1970 + Math.floor(i / 25),
        episodeNumber: (i % 25) + 1,
        name: `Kommissar - ${i + 1} - Einzigartiger Fall Nummer ${i + 1}`,
        aired: new Date(`${1970 + Math.floor(i / 25)}-06-15T18:15:00Z`),
        runtime: 90,
        metadataSource: "sonarr" as const,
      })),
    };
    const candidates: ApiResultItem[] = [
      makeItem({ title: "Einzigartiger Fall Nummer 1499", duration: 5350 }),
      ...Array.from({ length: 400 }, (_, i) =>
        makeItem({
          title: `Unpassender Beitrag ${i}`,
          duration: 5300,
          url_video: `https://cdn.example.invalid/unmatched-${i}.mp4`,
        })
      ),
    ];

    const startedAt = Date.now();
    const { result, report } = await withDecisionDiagnostics(async () =>
      matchSonarrEpisodes(bigShow, candidates, 300, 10, DEFAULT_LANGUAGE_POLICY, true)
    );
    const elapsedMs = Date.now() - startedAt;

    expect(result).toHaveLength(1);
    expect(result[0].episode.name).toContain("1499");
    expect(elapsedMs).toBeLessThan(250);
    expect(report.events).toContainEqual({
      stage: "identity",
      reason: "identity_verified",
      evidence: "proven",
      count: 1,
    });
  });

  it("resolves bundled rulesets by media.media_tvdbId (not internal mediaId) and uses broadcastAt for airdate fallback", async () => {
    const dailyShow: TvdbData = {
      id: 777001,
      name: "heute-show",
      germanName: "heute-show",
      aliases: [],
      episodes: [
        {
          seasonNumber: 2026,
          episodeNumber: 12,
          name: "Sendung vom 8. Juni 2026",
          aired: new Date("2026-06-08T00:00:00Z"),
          runtime: 30,
        },
      ],
    };

    mocks.getAllTopics.mockReturnValue(["heute-show"]);
    mocks.getRulesetsForTopic.mockReturnValue([
      {
        id: 10,
        mediaId: 2, // internal RundfunkArr row ID, NOT the TVDB ID!
        topic: "heute-show",
        priority: 0,
        filters: "[]",
        titleRegexRules: "[]",
        episodeRegex: "",
        seasonRegex: "",
        matchingStrategy: MatchingStrategy.ItemTitleEqualsAirdate,
        media: {
          media_id: 2,
          media_type: "show",
          media_name: "heute-show",
          media_tvdbId: 777001,
          media_tmdbId: null,
          media_imdbId: null,
        },
      },
    ]);
    vi.mocked(getBaseSeriesMetadata).mockImplementation(async (tvdbId: number) =>
      tvdbId === 777001 ? dailyShow : null
    );

    const lateUtcBroadcast = Math.floor(new Date("2026-06-07T22:30:00Z").getTime() / 1000); // 2026-06-08 in Berlin
    const sharedFullSync = Math.floor(new Date("2026-06-25T03:00:00Z").getTime() / 1000);
    const candidate = makeItem({
      channel: "ZDF",
      topic: "HEUTE-SHOW", // also proves normalized topic lookup in Stage 3
      title: "heute-show ohne Datum im Titel",
      duration: 1800,
      filmlisteTimestamp: sharedFullSync,
      contentDates: { broadcastAt: lateUtcBroadcast, catalogueUpdatedAt: sharedFullSync },
    });

    const result = await applyRulesetFilters(
      [candidate],
      undefined,
      undefined,
      new HttpRequestBudget(4)
    );
    expect(vi.mocked(getBaseSeriesMetadata)).toHaveBeenCalledWith(
      777001,
      expect.any(HttpRequestBudget)
    );
    expect(vi.mocked(getBaseSeriesMetadata)).not.toHaveBeenCalledWith(2, expect.anything());
    expect(result.matchedEpisodes).toHaveLength(1);
    expect(result.matchedEpisodes[0]).toMatchObject({
      tvdbId: 777001,
      episode: { seasonNumber: 2026, episodeNumber: 12 },
    });
  });

  it("blocks Stage-3 coordinate rulesets from bypassing Stage-2 misnumbering contradiction guard", async () => {
    const show: TvdbData = {
      id: 777002,
      name: "Krimi Nord",
      germanName: "Krimi Nord",
      aliases: [],
      sonarrVerifiedCoordinates: ["1:1"],
      episodes: [
        {
          seasonNumber: 1,
          episodeNumber: 1,
          name: "Mord im Norden",
          aired: new Date("2026-01-01T00:00:00Z"),
          runtime: 45,
          metadataSource: "sonarr",
        },
        {
          seasonNumber: 1,
          episodeNumber: 2,
          name: "Blutige Spur",
          aired: new Date("2026-01-08T00:00:00Z"),
          runtime: 45,
        },
      ],
    };

    mocks.getRulesetsForTopicAndTvdbId.mockReturnValue([
      {
        id: 77,
        mediaId: 777002,
        topic: "Krimi Nord",
        priority: 0,
        filters: "[]",
        titleRegexRules: "[]",
        seasonRegex: "(?<=S)(\\d{1,4})(?=/E)",
        episodeRegex: "(?<=E)(\\d{1,4})(?=\\))",
        matchingStrategy: MatchingStrategy.SeasonAndEpisodeNumber,
        media: {
          media_id: 77,
          media_type: "show",
          media_name: "Krimi Nord",
          media_tvdbId: 777002,
          media_tmdbId: null,
          media_imdbId: null,
        },
      },
    ]);

    const misnumbered = makeItem({
      topic: "Krimi Nord",
      title: "Blutige Spur (S01/E01)",
      duration: 45 * 60,
    });
    const result = await applyRulesetFilters(
      [misnumbered],
      show,
      777002,
      new HttpRequestBudget(4),
      ["Krimi Nord"]
    );
    expect(result.matchedEpisodes).toEqual([]);
  });
});
