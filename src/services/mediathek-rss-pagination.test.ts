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

vi.mock("./content-search", () => ({
  RSS_SYNC_CANDIDATE_LIMIT: 500,
  queryContent: mocks.queryContent,
  queryContentWindow: vi.fn(),
  getConfiguredLanguagePolicy: vi.fn(async () => DEFAULT_LANGUAGE_POLICY),
}));
vi.mock("./sonarr-rss", () => ({
  getSonarrRssMatches: mocks.getSonarrRssMatches,
}));
vi.mock("./rulesets", () => ({
  ensureRulesetsLoaded: mocks.ensureRulesetsLoaded,
}));
vi.mock("./tv-search-candidates", () => ({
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
vi.mock("./radarr-provider", () => ({
  getRadarrMonitoredMovies: mocks.getRadarrMonitoredMovies,
}));
vi.mock("@/lib/settings", () => ({
  getMinDurationSeconds: vi.fn(async () => 120),
  getSetting: vi.fn(async () => null),
}));
vi.mock("./mediathek-release", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mediathek-release")>();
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
} from "./mediathek";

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
});
