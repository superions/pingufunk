import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResultItem, MatchedEpisodeInfo } from "@/types";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";

const mocks = vi.hoisted(() => ({
  queryContent: vi.fn(),
  getSonarrRssMatches: vi.fn(),
  applyRulesetFilters: vi.fn(),
  ensureRulesetsLoaded: vi.fn(),
  resolveArteCatalogueCandidates: vi.fn(),
  listArrMovieSnapshots: vi.fn(),
  getRadarrMonitoredMovies: vi.fn(),
}));

vi.mock("@/orchestration/content-search", () => ({
  RSS_SYNC_CANDIDATE_LIMIT: 500,
  queryContent: mocks.queryContent,
  queryContentWindow: vi.fn(),
}));
vi.mock("@/orchestration/sonarr-rss", () => ({
  getSonarrRssMatches: mocks.getSonarrRssMatches,
}));
vi.mock("@/matching/rulesets", () => ({
  ensureRulesetsLoaded: mocks.ensureRulesetsLoaded,
}));
vi.mock("@/orchestration/tv-search-candidates", () => ({
  queryTvSearchCandidates: vi.fn(),
  resolveArteCatalogueCandidates: mocks.resolveArteCatalogueCandidates,
}));
vi.mock("@/matching/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/matching/pipeline")>();
  return {
    ...actual,
    applyRulesetFilters: mocks.applyRulesetFilters,
  };
});
vi.mock("@/inventory/store", () => ({
  listArrMovieSnapshots: mocks.listArrMovieSnapshots,
  listArrSeriesSnapshots: vi.fn(async () => []),
  arrMovieToTmdbData: vi.fn(),
}));
vi.mock("@/inventory/radarr-provider", () => ({
  getRadarrMonitoredMovies: mocks.getRadarrMonitoredMovies,
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    sourceEnrichment: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      upsert: vi.fn(async () => ({})),
    },
  },
}));
vi.mock("@/lib/settings", () => ({
  getMinDurationSeconds: vi.fn(async () => 120),
  getSetting: vi.fn(async () => null),
  getConfiguredLanguagePolicy: vi.fn(async () => DEFAULT_LANGUAGE_POLICY),
}));
vi.mock("./mediathek-release", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mediathek-release")>();
  return {
    ...actual,
    getQualityPreference: vi.fn(async () => "720p"),
  };
});

import {
  clearRssPageSnapshots,
  fetchMixedSearchForRssSync,
  fetchSearchResultsForRssSync,
} from "./mediathek";
import { generateMatchedMovieRssItems, generateRssItems } from "./item-builder";
import { assembleMovieReleases, assembleRecentMovieReleases } from "./mediathek-release";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { withIndexerApiKey, withIndexerUrl } from "@/lib/indexer-url";

function makeEpisode(num: number): MatchedEpisodeInfo {
  const item: ApiResultItem = {
    channel: "ARD",
    topic: "Testserie",
    title: `Folge ${num}`,
    description: "Synthetic",
    filmlisteTimestamp: 1_700_000_000 + num * 60,
    duration: 2700,
    size: 500_000_000,
    url_website: `https://example.org/ep/${num}`,
    url_video: `https://example.org/ep/${num}.mp4?quality=720p`,
    url_video_low: "",
    url_video_hd: "",
    audioLanguage: "deu",
  };
  return {
    episode: {
      name: `Folge ${num}`,
      aired: new Date("2026-01-01T00:00:00Z"),
      runtime: 45,
      seasonNumber: 1,
      episodeNumber: num,
    },
    item,
    showName: "Testserie",
    matchedTitle: "Testserie",
    tvdbId: 9001,
  };
}

describe("A5.6 RSS snapshot pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRssPageSnapshots();
    mocks.ensureRulesetsLoaded.mockResolvedValue(undefined);
    mocks.getSonarrRssMatches.mockResolvedValue([makeEpisode(1), makeEpisode(2), makeEpisode(3)]);
    mocks.queryContent.mockResolvedValue([]);
    mocks.resolveArteCatalogueCandidates.mockImplementation(async (rows: ApiResultItem[]) => rows);
    mocks.applyRulesetFilters.mockResolvedValue({ matchedEpisodes: [], unmatchedItems: [] });
    mocks.listArrMovieSnapshots.mockResolvedValue([]);
    mocks.getRadarrMonitoredMovies.mockResolvedValue([]);
  });

  it("serves offset > 0 pages from the 60s snapshot without recomputing providers and invalidates on clearRssPageSnapshots()", async () => {
    const page1 = await fetchSearchResultsForRssSync(2, 0);
    expect(page1).toContain('offset="0" total="3"');
    expect(mocks.queryContent).toHaveBeenCalledTimes(1);

    // Page 2 (`offset=2`) must reuse the snapshot with ZERO additional provider queries
    const page2 = await fetchSearchResultsForRssSync(2, 2);
    expect(page2).toContain('offset="2" total="3"');
    expect(mocks.queryContent).toHaveBeenCalledTimes(1);

    // After explicit invalidation (settings/catalogue/inventory sync), next page recomputes cleanly
    clearRssPageSnapshots();
    const page2AfterClear = await fetchSearchResultsForRssSync(2, 2);
    expect(page2AfterClear).toContain('offset="2" total="3"');
    expect(mocks.queryContent).toHaveBeenCalledTimes(2);
  });

  it("caches mixed Movie+TV RSS snapshots across offset > 0 pages", async () => {
    const first = await fetchMixedSearchForRssSync(2, 0, ["2000", "5000"]);
    expect(first).toContain('offset="0" total="3"');
    const callsAfterFirst = mocks.queryContent.mock.calls.length;

    const second = await fetchMixedSearchForRssSync(2, 2, ["2000", "5000"]);
    expect(second).toContain('offset="2" total="3"');
    expect(mocks.queryContent.mock.calls.length).toBe(callsAfterFirst);
  });

  it("applies request-local apikey per serialization without freezing secrets in rssPageSnapshots (R1.1)", async () => {
    const secret = "snapshot-secret-key-7744";
    const prevPublic = process.env.PINGUFUNK_PUBLIC_URL;
    process.env.PINGUFUNK_PUBLIC_URL = "https://media.example.invalid/pingufunk";
    try {
      // Request 1 (offset=0, query apikey) populates snapshot and emits &apikey= on subpath origin
      const page1QueryAuth = await withIndexerUrl("http://localhost/api/newznab", () =>
        withIndexerApiKey(secret, () => fetchSearchResultsForRssSync(2, 0))
      );
      expect(page1QueryAuth).toContain("https://media.example.invalid/pingufunk/api/newznab?t=get");
      expect(page1QueryAuth).toContain(`apikey=${secret}`);

      // Request 2 (offset=2, X-Api-Key header -> undefined query key) hits snapshot and emits NO apikey
      const page2HeaderAuth = await withIndexerUrl("http://localhost/api/newznab", () =>
        withIndexerApiKey(undefined, () => fetchSearchResultsForRssSync(2, 2))
      );
      expect(page2HeaderAuth).toContain(
        "https://media.example.invalid/pingufunk/api/newznab?t=get"
      );
      expect(page2HeaderAuth).not.toContain("apikey=");
      expect(page2HeaderAuth).not.toContain(secret);
      expect(mocks.queryContent).toHaveBeenCalledTimes(1);

      // Request 3 (offset=2, query apikey) hits same snapshot and emits &apikey= again
      const page2QueryAuth = await withIndexerUrl("http://localhost/api/newznab", () =>
        withIndexerApiKey(secret, () => fetchSearchResultsForRssSync(2, 2))
      );
      expect(page2QueryAuth).toContain(`apikey=${secret}`);
      expect(mocks.queryContent).toHaveBeenCalledTimes(1);
    } finally {
      if (prevPublic === undefined) delete process.env.PINGUFUNK_PUBLIC_URL;
      else process.env.PINGUFUNK_PUBLIC_URL = prevPublic;
    }
  });

  it("fetches the primary catalogue window before optional Sonarr RSS, passes an isolated sub-budget, and never fails with 503 when Sonarr RSS throws", async () => {
    const callOrder: string[] = [];
    const catalogueRow: ApiResultItem = {
      channel: "HR",
      topic: "Tatort",
      title: "Murot und das Gespenst",
      description: "",
      filmlisteTimestamp: 1_797_801_000,
      contentDates: { catalogueUpdatedAt: 1_797_801_000, broadcastAt: 1_797_796_500 },
      duration: 5340,
      size: 1_500_000_000,
      url_website: "https://www.ardmediathek.de/video/tatort/murot",
      url_video: "https://cdn.ard.example/murot.mp4",
      url_video_low: "",
      url_video_hd: "",
      audioLanguage: "deu",
    };
    let observedParentDeadline = 0;
    let observedSonarrDeadline = 0;
    let observedWindowArg: readonly ApiResultItem[] | undefined;

    mocks.queryContent.mockImplementation(async (_q, _limit, opts) => {
      callOrder.push("catalogue");
      observedParentDeadline = opts?.requestBudget?.deadlineAt ?? 0;
      return [catalogueRow];
    });
    mocks.getSonarrRssMatches.mockImplementation(async (_loadBase, sonarrBudget, windowItems) => {
      callOrder.push("sonarr");
      observedSonarrDeadline = sonarrBudget?.deadlineAt ?? 0;
      observedWindowArg = windowItems;
      return [makeEpisode(1)];
    });

    const xml = await fetchSearchResultsForRssSync(10, 0);
    expect(xml).toContain('total="1"');
    expect(callOrder).toEqual(["catalogue", "sonarr"]);
    expect(observedWindowArg).toEqual([catalogueRow]);
    // Isolated sub-budget reserves at least 6s of enrichment headroom from the 15s parent budget.
    expect(observedSonarrDeadline).toBeGreaterThan(0);
    expect(observedParentDeadline - observedSonarrDeadline).toBeGreaterThanOrEqual(5_500);

    // Throwing in optional Sonarr RSS must still serve healthy catalogue matches (never 503).
    clearRssPageSnapshots();
    mocks.applyRulesetFilters.mockResolvedValue({
      matchedEpisodes: [makeEpisode(2)],
      unmatchedItems: [],
    });
    mocks.getSonarrRssMatches.mockRejectedValue(new Error("Sonarr RSS budget exhausted"));
    const fallbackXml = await fetchSearchResultsForRssSync(10, 0);
    expect(fallbackXml).toContain('total="1"');
    expect(fallbackXml).toContain("Folge.2");

    // When primary catalogue work leaves less than the 6s enrichment reserve, computeTvRssItems
    // passes a valid 1ms sub-budget (never throwing FetchBudgetError on invalid 0-attempt args).
    clearRssPageSnapshots();
    vi.useFakeTimers();
    try {
      mocks.queryContent.mockImplementation(async () => {
        vi.advanceTimersByTime(10_500);
        return [catalogueRow];
      });
      mocks.applyRulesetFilters.mockResolvedValue({ matchedEpisodes: [], unmatchedItems: [] });
      let tightBudgetMs = -1;
      mocks.getSonarrRssMatches.mockImplementation(async (_loadBase, sonarrBudget) => {
        tightBudgetMs = sonarrBudget ? sonarrBudget.deadlineAt - Date.now() : -1;
        return [makeEpisode(3)];
      });
      const tightXml = await fetchSearchResultsForRssSync(10, 0);
      expect(tightXml).toContain('total="1"');
      expect(tightXml).toContain("Folge.3");
      expect(tightBudgetMs).toBeGreaterThanOrEqual(0);
      expect(tightBudgetMs).toBeLessThanOrEqual(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prefers contentDates.broadcastAt over shared filmlisteTimestamp for pubDate and drops conflicted movie remakes", async () => {
    const sharedSyncEpoch = Math.floor(new Date("2026-06-20T03:00:00Z").getTime() / 1000);
    const olderBroadcast = Math.floor(new Date("2026-06-10T18:00:00Z").getTime() / 1000);
    const newerBroadcast = Math.floor(new Date("2026-06-18T20:15:00Z").getTime() / 1000);

    const older = makeEpisode(1);
    older.item.filmlisteTimestamp = sharedSyncEpoch;
    older.item.contentDates = { broadcastAt: olderBroadcast, catalogueUpdatedAt: sharedSyncEpoch };
    const newer = makeEpisode(2);
    newer.item.filmlisteTimestamp = sharedSyncEpoch;
    newer.item.contentDates = { broadcastAt: newerBroadcast, catalogueUpdatedAt: sharedSyncEpoch };

    const [olderRss] = generateRssItems(older, "720p");
    const [newerRss] = generateRssItems(newer, "720p");
    expect(olderRss.pubDate).toBe(new Date(olderBroadcast * 1000).toUTCString());
    expect(newerRss.pubDate).toBe(new Date(newerBroadcast * 1000).toUTCString());
    expect(newerRss.attributes).toContainEqual({
      name: "usenetdate",
      value: new Date(newerBroadcast * 1000).toUTCString(),
    });
    expect(Date.parse(newerRss.pubDate)).toBeGreaterThan(Date.parse(olderRss.pubDate));

    const movieData = {
      tmdbId: 505,
      imdbId: "tt0000505",
      title: "Remake Film",
      germanTitle: "Remake Film",
      runtime: 90,
      productionYear: 2024,
      releaseDate: "2024-05-01",
    };
    const remakeItem = {
      ...older.item,
      topic: "Spielfilm",
      title: "Remake Film (1985)",
      duration: 5400,
    };

    // Confirmed year_conflict must be dropped from both explicit search and recent RSS
    expect(
      generateMatchedMovieRssItems(
        {
          item: remakeItem,
          score: 100,
          titleMatch: "exact",
          durationDiff: 0,
          identityVerified: false,
          conflictReason: "year_conflict",
        },
        movieData,
        "720p"
      )
    ).toEqual([]);

    expect(
      await assembleRecentMovieReleases(
        [
          {
            match: {
              item: remakeItem,
              score: 100,
              titleMatch: "exact",
              durationDiff: 0,
              identityVerified: false,
              conflictReason: "year_conflict",
            },
            movie: movieData,
          },
        ],
        new HttpRequestBudget(4, 5_000),
        "720p"
      )
    ).toEqual([]);

    // Confirmed year_conflict must be dropped before enrichment in assembleMovieReleases and never evict a valid film sharing url_website
    const validFilmItem = {
      ...older.item,
      topic: "Spielfilm",
      title: "Remake Film (2024)",
      duration: 5400,
      audioLanguage: undefined,
    };
    const assembledValid = await assembleMovieReleases(
      [
        {
          item: { ...remakeItem, url_website: validFilmItem.url_website, audioLanguage: "deu" },
          score: 100,
          titleMatch: "exact",
          durationDiff: 0,
          identityVerified: false,
          conflictReason: "year_conflict",
        },
        {
          item: validFilmItem,
          score: 100,
          titleMatch: "exact",
          durationDiff: 0,
          identityVerified: true,
        },
      ],
      movieData,
      new HttpRequestBudget(4, 5_000),
      "720p"
    );
    expect(assembledValid).toHaveLength(1);
    expect(assembledValid[0].title).toContain("Remake.Film.2024");

    // Unverified candidate without conflictReason (e.g. missing movie runtime) still emits neutral generic item
    const neutral = generateMatchedMovieRssItems(
      {
        item: { ...remakeItem, title: "Remake Film" },
        score: 100,
        titleMatch: "exact",
        durationDiff: 0,
        identityVerified: false,
      },
      { ...movieData, runtime: null },
      "720p"
    );
    expect(neutral).toHaveLength(1);
    expect(neutral[0].pubDate).toBe(new Date(olderBroadcast * 1000).toUTCString());
  });
});
