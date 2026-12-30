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
    mocks.ensureRulesetsLoaded.mockResolvedValue(undefined);
    mocks.getSonarrRssMatches.mockResolvedValue([makeEpisode(1), makeEpisode(2), makeEpisode(3)]);
    mocks.queryContent.mockResolvedValue([]);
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
});
