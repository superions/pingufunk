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
  getConfiguredLanguagePolicy: vi.fn(async () => DEFAULT_LANGUAGE_POLICY),
}));
vi.mock("@/matching/sonarr-rss", () => ({
  getSonarrRssMatches: mocks.getSonarrRssMatches,
}));
vi.mock("@/matching/rulesets", () => ({
  ensureRulesetsLoaded: mocks.ensureRulesetsLoaded,
}));
vi.mock("@/matching/tv-search-candidates", () => ({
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
vi.mock("@/lib/settings", () => ({
  getMinDurationSeconds: vi.fn(async () => 120),
  getSetting: vi.fn(async () => null),
}));
vi.mock("@/matching/mediathek-release", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/matching/mediathek-release")>();
  return {
    ...actual,
    getQualityPreference: vi.fn(async () => "720p"),
    isHlsEnabled: vi.fn(async () => true),
  };
});

import {
  clearRssPageSnapshots,
  fetchMixedSearchForRssSync,
  fetchSearchResultsForRssSync,
} from "@/matching/mediathek";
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
});
