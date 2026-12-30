import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResultItem, MatchedEpisodeInfo } from "@/types";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";

const mocks = vi.hoisted(() => ({
  queryContent: vi.fn(),
  queryTvSearchCandidates: vi.fn(),
  getSonarrRssMatches: vi.fn(),
  applyRulesetFilters: vi.fn(),
  ensureRulesetsLoaded: vi.fn(),
  resolveArteCatalogueCandidates: vi.fn(),
  listArrMovieSnapshots: vi.fn(),
  getRadarrMonitoredMovies: vi.fn(),
  arrMovieToTmdbData: vi.fn((movie: Record<string, unknown>) => movie),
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
  getRulesetContext: () => "rss-pagination-test",
}));
vi.mock("@/orchestration/tv-search-candidates", () => ({
  queryTvSearchCandidates: mocks.queryTvSearchCandidates,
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
  arrMovieToTmdbData: mocks.arrMovieToTmdbData,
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
  clearMovieSearchPageSnapshots,
  clearRssPageSnapshots,
  fetchMixedSearchByQuery,
  fetchMixedSearchForRssSync,
  fetchMovieSearchByQuery,
  fetchMovieSearchResults,
  fetchSearchResultsForRssSync,
} from "./mediathek";
import { withIndexerApiKey, withIndexerUrl, withReleaseSigningKey } from "@/lib/indexer-url";

const TEST_SIGNING_KEY = Buffer.alloc(32, 0x51);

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
    clearMovieSearchPageSnapshots();
    mocks.ensureRulesetsLoaded.mockResolvedValue(undefined);
    mocks.getSonarrRssMatches.mockResolvedValue([makeEpisode(1), makeEpisode(2), makeEpisode(3)]);
    mocks.queryContent.mockResolvedValue([]);
    mocks.queryTvSearchCandidates.mockResolvedValue([]);
    mocks.resolveArteCatalogueCandidates.mockImplementation(async (rows: ApiResultItem[]) => rows);
    mocks.applyRulesetFilters.mockResolvedValue({ matchedEpisodes: [], unmatchedItems: [] });
    mocks.listArrMovieSnapshots.mockResolvedValue([]);
    mocks.getRadarrMonitoredMovies.mockResolvedValue([]);
  });

  it("serves offset > 0 pages from the 60s snapshot without recomputing providers and invalidates on clearRssPageSnapshots()", async () => {
    const page1 = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchSearchResultsForRssSync(2, 0)
    );
    expect(page1).toContain('offset="0" total="3"');
    expect(mocks.queryContent).toHaveBeenCalledTimes(1);

    // Page 2 (`offset=2`) must reuse the snapshot with ZERO additional provider queries
    const page2 = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchSearchResultsForRssSync(2, 2)
    );
    expect(page2).toContain('offset="2" total="3"');
    expect(mocks.queryContent).toHaveBeenCalledTimes(1);

    // After explicit invalidation (settings/catalogue/inventory sync), next page recomputes cleanly
    clearRssPageSnapshots();
    const page2AfterClear = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchSearchResultsForRssSync(2, 2)
    );
    expect(page2AfterClear).toContain('offset="2" total="3"');
    expect(mocks.queryContent).toHaveBeenCalledTimes(2);
  });

  it("caches mixed Movie+TV RSS snapshots across offset > 0 pages", async () => {
    const first = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchMixedSearchForRssSync(2, 0, ["2000", "5000"])
    );
    expect(first).toContain('offset="0" total="3"');
    const callsAfterFirst = mocks.queryContent.mock.calls.length;

    const second = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchMixedSearchForRssSync(2, 2, ["2000", "5000"])
    );
    expect(second).toContain('offset="2" total="3"');
    expect(mocks.queryContent.mock.calls.length).toBe(callsAfterFirst);
  });

  it("applies request-local apikey per serialization without freezing secrets in rssPageSnapshots (R1.1)", async () => {
    const secret = "snapshot-secret-key-7744";
    const prevPublic = process.env.PINGUFUNK_PUBLIC_URL;
    process.env.PINGUFUNK_PUBLIC_URL = "https://media.example.invalid/pingufunk";
    try {
      // Request 1 (offset=0, query apikey) populates snapshot and emits &apikey= on subpath origin
      const page1QueryAuth = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
        withIndexerUrl("http://localhost/api/newznab", () =>
          withIndexerApiKey(secret, () => fetchSearchResultsForRssSync(2, 0))
        )
      );
      expect(page1QueryAuth).toContain("https://media.example.invalid/pingufunk/api/newznab?t=get");
      expect(page1QueryAuth).toContain(`apikey=${secret}`);

      // Request 2 (offset=2, X-Api-Key header -> undefined query key) hits snapshot and emits NO apikey
      const page2HeaderAuth = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
        withIndexerUrl("http://localhost/api/newznab", () =>
          withIndexerApiKey(undefined, () => fetchSearchResultsForRssSync(2, 2))
        )
      );
      expect(page2HeaderAuth).toContain(
        "https://media.example.invalid/pingufunk/api/newznab?t=get"
      );
      expect(page2HeaderAuth).not.toContain("apikey=");
      expect(page2HeaderAuth).not.toContain(secret);
      expect(mocks.queryContent).toHaveBeenCalledTimes(1);

      // Request 3 (offset=2, query apikey) hits same snapshot and emits &apikey= again
      const page2QueryAuth = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
        withIndexerUrl("http://localhost/api/newznab", () =>
          withIndexerApiKey(secret, () => fetchSearchResultsForRssSync(2, 2))
        )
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

    const xml = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchSearchResultsForRssSync(10, 0)
    );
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
    const fallbackXml = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchSearchResultsForRssSync(10, 0)
    );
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
      const tightXml = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
        fetchSearchResultsForRssSync(10, 0)
      );
      expect(tightXml).toContain('total="1"');
      expect(tightXml).toContain("Folge.3");
      expect(tightBudgetMs).toBeGreaterThanOrEqual(0);
      expect(tightBudgetMs).toBeLessThanOrEqual(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sorts RSS items by contentDates.broadcastAt and gives TV and Movie RSS isolated budgets in mixed RSS (R3.3)", async () => {
    // 1. broadcastAt controls pubDate & RSS ordering even when filmlisteTimestamp is inverted by a full sync
    const olderBroadcast = makeEpisode(1);
    olderBroadcast.item.filmlisteTimestamp = 1_790_000_999;
    olderBroadcast.item.contentDates = {
      broadcastAt: 1_710_000_000,
      catalogueUpdatedAt: 1_790_000_999,
    };
    const newerBroadcast = makeEpisode(2);
    newerBroadcast.item.filmlisteTimestamp = 1_780_000_000;
    newerBroadcast.item.contentDates = {
      broadcastAt: 1_720_000_000,
      catalogueUpdatedAt: 1_780_000_000,
    };
    mocks.getSonarrRssMatches.mockResolvedValue([olderBroadcast, newerBroadcast]);

    const sortedXml = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchSearchResultsForRssSync(10, 0)
    );
    expect(sortedXml.indexOf("Folge.2")).toBeLessThan(sortedXml.indexOf("Folge.1"));
    expect(sortedXml).toContain(new Date(1_720_000_000 * 1000).toUTCString());

    // 2. Mixed RSS passes distinct HttpRequestBudget instances to TV and Movie sub-tasks
    clearRssPageSnapshots();
    const observedBudgets: unknown[] = [];
    mocks.getRadarrMonitoredMovies.mockResolvedValue([
      {
        tmdbId: 500,
        title: "Alpenfilm",
        germanTitle: "Alpenfilm",
        year: 2024,
        runtime: 90,
        aliases: [],
      },
    ]);
    mocks.queryContent.mockImplementation(async (_q, _limit, opts) => {
      observedBudgets.push(opts?.requestBudget);
      return [];
    });

    await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchMixedSearchForRssSync(10, 0, ["2000", "5000"])
    );
    expect(observedBudgets).toHaveLength(2);
    expect(observedBudgets[0]).toBeDefined();
    expect(observedBudgets[1]).toBeDefined();
    expect(observedBudgets[0]).not.toBe(observedBudgets[1]);
  });

  it("caches offset > 0 pages for movie ID search, movie text search, and mixed text search and invalidates on clearMovieSearchPageSnapshots() (R3.3)", async () => {
    const movieItems: ApiResultItem[] = [1, 2, 3].map((num) => ({
      channel: "ARTE",
      topic: "Spielfilm",
      title: `Alpenfilm Teil ${num}`,
      description: "",
      filmlisteTimestamp: 1_700_000_000 + num * 60,
      duration: 5400,
      size: 1_200_000_000,
      url_website: `https://example.org/movie/${num}`,
      url_video: `https://example.org/movie/${num}.mp4?quality=720p`,
      url_video_low: "",
      url_video_hd: "",
      audioLanguage: "deu",
    }));

    // 1. fetchMovieSearchByQuery pagination snapshot
    mocks.queryContent.mockResolvedValue(movieItems);
    const qPage0 = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchMovieSearchByQuery("Alpenfilm 2024", 2, 0)
    );
    expect(qPage0).toContain('offset="0" total="3"');
    const qCalls = mocks.queryContent.mock.calls.length;
    const qPage1 = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchMovieSearchByQuery("Alpenfilm 2024", 2, 2)
    );
    expect(qPage1).toContain('offset="2" total="3"');
    expect(mocks.queryContent).toHaveBeenCalledTimes(qCalls);

    clearMovieSearchPageSnapshots();
    await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchMovieSearchByQuery("Alpenfilm 2024", 2, 2)
    );
    expect(mocks.queryContent.mock.calls.length).toBeGreaterThan(qCalls);

    // 2. fetchMovieSearchResults pagination snapshot
    clearMovieSearchPageSnapshots();
    mocks.queryContent.mockClear();
    mocks.queryContent.mockResolvedValue([
      {
        ...movieItems[0],
        title: "Alpenfilm (2024)",
        url_video: "https://example.org/movie/a.mp4?quality=720p",
      },
      {
        ...movieItems[1],
        title: "Alpenfilm (2024)",
        url_video: "https://example.org/movie/b.mp4?quality=720p",
      },
    ]);
    const tmdbMovie = {
      tmdbId: 900,
      imdbId: null,
      title: "Alpenfilm",
      germanTitle: "Alpenfilm",
      releaseDate: "2024-05-01",
      runtime: 90,
      aliases: [],
    };
    const idPage0 = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchMovieSearchResults(tmdbMovie, 1, 0)
    );
    expect(idPage0).toContain('offset="0"');
    const idCalls = mocks.queryContent.mock.calls.length;
    await withReleaseSigningKey(TEST_SIGNING_KEY, () => fetchMovieSearchResults(tmdbMovie, 1, 1));
    expect(mocks.queryContent).toHaveBeenCalledTimes(idCalls);

    // 3. fetchMixedSearchByQuery pagination snapshot
    clearMovieSearchPageSnapshots();
    mocks.queryContent.mockClear();
    mocks.queryTvSearchCandidates.mockClear();
    mocks.queryTvSearchCandidates.mockResolvedValue([]);
    mocks.queryContent.mockResolvedValue(movieItems);
    const mixedPage0 = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchMixedSearchByQuery("Alpenfilm", 2, 0, ["2000", "5000"])
    );
    expect(mixedPage0).toContain('offset="0" total="3"');
    const mixedQueryCalls = mocks.queryContent.mock.calls.length;
    const mixedTvCalls = mocks.queryTvSearchCandidates.mock.calls.length;
    const mixedPage1 = await withReleaseSigningKey(TEST_SIGNING_KEY, () =>
      fetchMixedSearchByQuery("Alpenfilm", 2, 2, ["2000", "5000"])
    );
    expect(mixedPage1).toContain('offset="2" total="3"');
    expect(mocks.queryContent).toHaveBeenCalledTimes(mixedQueryCalls);
    expect(mocks.queryTvSearchCandidates).toHaveBeenCalledTimes(mixedTvCalls);
  });
});
