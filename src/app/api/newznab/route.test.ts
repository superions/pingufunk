import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { withReleaseSigningKey } from "@/lib/indexer-url";
import {
  clearReleaseSigningKeyCache,
  createInMemoryReleaseSigningKeyStore,
  getReleaseSigningKey,
  setReleaseSigningKeyStoreForTests,
} from "@/lib/release-signing-key";
import { parseNewznabXml } from "@/lib/xml";
import type { ApiResultItem, TvSearchContext } from "@/types";
import {
  convertItemsToRss,
  extractRssReleaseTitles,
  formatSearchDecisionDetail,
  generateGenericRssItems,
  generateRssItems,
  getValidationRss,
} from "@/protocol/newznab";
import { parseNzbContent } from "@/protocol/nzb-release";
import { GET as downloadNzb } from "./fake_nzb_download/route";
import { GET as GETApiAlias } from "./api/route";

const mediathekMocks = vi.hoisted(() => ({
  fetchSearchResultsById: vi.fn(),
  fetchSearchResultsByString: vi.fn(),
  fetchSearchResultsForRssSync: vi.fn(),
  fetchMovieSearchResults: vi.fn(),
  fetchMovieSearchByQuery: vi.fn(),
  fetchMovieSearchForRssSync: vi.fn(),
  fetchMixedSearchForRssSync: vi.fn(),
  fetchMixedSearchByQuery: vi.fn(),
}));
const showMocks = vi.hoisted(() => ({
  getShowInfoByTvdbId: vi.fn(),
  resolveSeries: vi.fn(),
}));
const tmdbMocks = vi.hoisted(() => ({
  getMovieInfoByTmdbId: vi.fn(),
  getMovieInfoByImdbId: vi.fn(),
}));
const radarrMocks = vi.hoisted(() => ({ getRadarrMovie: vi.fn() }));
const downloadMocks = vi.hoisted(() => ({ addToQueue: vi.fn() }));
vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn(async () => null),
  getCredentialSetting: vi.fn(async () => null),
  withSettingsSnapshot: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

vi.mock("@/protocol/newznab/mediathek", () => mediathekMocks);
vi.mock("@/metadata", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/metadata")>();
  return {
    ...actual,
    resolveSeries: (
      input: {
        tvdbId?: number | null;
        imdbId?: string | null;
        tmdbId?: number | null;
        tvMazeId?: number | null;
        tvRageId?: number | null;
      },
      budget?: unknown
    ) => {
      if (showMocks.resolveSeries.getMockImplementation()) {
        return showMocks.resolveSeries(input, budget);
      }
      return showMocks.getShowInfoByTvdbId(input.tvdbId, budget);
    },
  };
});
vi.mock("@/metadata/tmdb", () => tmdbMocks);
vi.mock("@/inventory/radarr-provider", () => radarrMocks);
vi.mock("@/downloads/download", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/downloads/download")>();
  return { ...actual, addToQueue: downloadMocks.addToQueue };
});

import { GET } from "./route";
import { GET as sabGet, POST as addToQueue } from "../route";
import { GET as getDiagnostics } from "../diagnostics/route";
import { clearActivities, listActivities } from "@/lib/activity-log";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import {
  resetLiveEventsForTests,
  subscribeLiveEvents,
  type LiveActivityEvent,
} from "@/lib/live-events";

const EMPTY_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">
  <channel><newznab:response offset="0" total="0"/></channel>
</rss>`;

beforeEach(() => {
  vi.clearAllMocks();
  clearActivities();
  resetLiveEventsForTests();
  delete process.env.PINGUFUNK_API_KEY;
  delete process.env.PINGUFUNK_API_KEY_FILE;
  delete process.env.PINGUFUNK_TOKEN_SECRET;
  delete process.env.PINGUFUNK_TOKEN_SECRET_FILE;
  setReleaseSigningKeyStoreForTests(createInMemoryReleaseSigningKeyStore());
  clearReleaseSigningKeyCache();
  showMocks.resolveSeries.mockReset();
  radarrMocks.getRadarrMovie.mockResolvedValue(null);
  tmdbMocks.getMovieInfoByTmdbId.mockResolvedValue(null);
  tmdbMocks.getMovieInfoByImdbId.mockResolvedValue(null);
  mediathekMocks.fetchSearchResultsForRssSync.mockResolvedValue(EMPTY_RSS);
  mediathekMocks.fetchMovieSearchForRssSync.mockResolvedValue(EMPTY_RSS);
  mediathekMocks.fetchMixedSearchForRssSync.mockResolvedValue(EMPTY_RSS);
  mediathekMocks.fetchMixedSearchByQuery.mockResolvedValue(EMPTY_RSS);
  downloadMocks.addToQueue.mockResolvedValue({ id: "synthetic-queue-item" });
});

afterEach(() => {
  delete process.env.PINGUFUNK_API_KEY;
  delete process.env.PINGUFUNK_API_KEY_FILE;
  delete process.env.PINGUFUNK_TOKEN_SECRET;
  delete process.env.PINGUFUNK_TOKEN_SECRET_FILE;
  setReleaseSigningKeyStoreForTests(null);
  clearReleaseSigningKeyCache();
});

it.each([
  "limit=-1",
  "limit=0",
  "limit=5001",
  "limit=10junk",
  "limit=NaN",
  "limit=1&limit=1",
  "offset=-1",
  "offset=1junk",
  "offset=2147483648",
  "offset=0&offset=0",
  "t=movie&t=tvsearch",
])("rejects ambiguous or unsupported pagination before provider work: %s", async (parameters) => {
  const response = await GET(
    new NextRequest(
      "http://localhost/api/newznab?" +
        (parameters.startsWith("t=") ? parameters : "t=movie&" + parameters)
    )
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/xml");
  expect(await response.text()).toContain('<error code="201"');
  expect(radarrMocks.getRadarrMovie).not.toHaveBeenCalled();
  expect(mediathekMocks.fetchMovieSearchForRssSync).not.toHaveBeenCalled();
});

describe("one movie contract for direct and forwarded indexer requests", () => {
  const movie = {
    tmdbId: 42,
    imdbId: "tt0000042",
    title: "Original Film",
    germanTitle: "Beispielfilm",
    productionYear: 1998,
    releaseDate: null,
    runtime: 90,
  };

  it.each(["movie", "search&cat=2000"])(
    "resolves the search goal on the same budget: %s",
    async (type) => {
      radarrMocks.getRadarrMovie.mockResolvedValue(movie);
      mediathekMocks.fetchMovieSearchResults.mockResolvedValue(EMPTY_RSS);
      const response = await GETApiAlias(
        new NextRequest(
          "http://localhost/api/newznab/api?t=" +
            type +
            "&tmdbid=42&imdbid=0000042&q=Beispielfilm+1998"
        )
      );
      expect(response.status).toBe(200);
      const budget = radarrMocks.getRadarrMovie.mock.calls[0][2];
      expect(mediathekMocks.fetchMovieSearchResults).toHaveBeenCalledWith(
        movie,
        100,
        0,
        budget,
        type === "movie" ? [] : ["2000"]
      );
      expect(tmdbMocks.getMovieInfoByTmdbId).not.toHaveBeenCalled();
      expect(await response.text()).toBe(EMPTY_RSS);
    }
  );

  it("does not search after a metadata/query identity conflict", async () => {
    radarrMocks.getRadarrMovie.mockResolvedValue(movie);
    const response = await GET(
      new NextRequest("http://localhost/api/newznab?t=movie&tmdbid=42&q=Foreign+Film")
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<error code="201"');
    expect(mediathekMocks.fetchMovieSearchResults).not.toHaveBeenCalled();
    expect(mediathekMocks.fetchMovieSearchByQuery).not.toHaveBeenCalled();
  });

  it("does not camouflage an enabled integration outage as successful empty RSS", async () => {
    radarrMocks.getRadarrMovie.mockRejectedValue(new Error("synthetic private detail"));
    const response = await GET(new NextRequest("http://localhost/api/newznab?t=movie&tmdbid=42"));
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(body).toContain('<error code="900"');
    expect(body).not.toContain("private detail");
    expect(tmdbMocks.getMovieInfoByTmdbId).not.toHaveBeenCalled();
    expect(mediathekMocks.fetchMovieSearchByQuery).not.toHaveBeenCalled();
  });

  it("preserves offset when an ID cannot be resolved without any configured metadata", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/newznab?t=movie&tmdbid=42&offset=7")
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('offset="7" total="0"');
    expect(mediathekMocks.fetchMovieSearchByQuery).not.toHaveBeenCalled();
  });

  it("continues an independent text search after an optional lookup fails without resetting budget", async () => {
    radarrMocks.getRadarrMovie.mockRejectedValue(new Error("synthetic failure"));
    mediathekMocks.fetchMovieSearchByQuery.mockResolvedValue(EMPTY_RSS);
    const response = await GET(
      new NextRequest("http://localhost/api/newznab?t=movie&tmdbid=42&q=Beispielfilm+1998")
    );
    const budget = radarrMocks.getRadarrMovie.mock.calls[0][2];
    expect(response.status).toBe(200);
    expect(mediathekMocks.fetchMovieSearchByQuery).toHaveBeenCalledWith(
      "Beispielfilm 1998",
      100,
      0,
      budget,
      []
    );
    expect(tmdbMocks.getMovieInfoByTmdbId).not.toHaveBeenCalled();

    const diag = (await (
      await getDiagnostics(new NextRequest("http://localhost/api/diagnostics?filter=error"))
    ).json()) as { events: Array<{ type: string; outcome: string; errorCode?: string }> };
    expect(diag.events[0]).toMatchObject({
      type: "movie",
      outcome: "partial",
      errorCode: "movie_metadata_partial",
    });
  });

  it("round-trips the same honest candidate through both paths, RSS, NZB and the queue parser", async () => {
    const source: ApiResultItem = {
      channel: "Synthetic Channel",
      topic: "Filmreihe",
      title: "Original Film",
      description: "No verified production year or language",
      filmlisteTimestamp: 1_700_000_000,
      duration: 5400,
      size: 1_000_000_000,
      url_website: "https://example.org/film",
      url_video: "https://example.org/film.mp4?quality=720p",
      url_video_low: "",
      url_video_hd: "",
    };
    const [release] = generateGenericRssItems(source, "720p", "movie");
    const signingKey = await getReleaseSigningKey();
    const rss = withReleaseSigningKey(signingKey, () => convertItemsToRss([release], 100, 0));
    mediathekMocks.fetchMovieSearchByQuery.mockResolvedValue(rss);
    const direct = await GET(
      new NextRequest("http://localhost/api/newznab?t=movie&q=Original+Film+1998")
    );
    const forwarded = await GETApiAlias(
      new NextRequest("http://localhost/api/newznab/api?t=search&cat=2000&q=Original+Film+1998")
    );
    expect(await direct.text()).toBe(await forwarded.text());
    expect(release.title).toContain("Original.Film");
    expect(release.title).not.toMatch(/1998|2023|GERMAN/);
    expect(release.attributes.map((attribute) => attribute.name)).not.toContain("tmdbid");
    expect(release.attributes.map((attribute) => attribute.name)).not.toContain("imdbid");
    const parsed = parseNewznabXml(rss);
    const enclosureUrl = parsed.rss.channel.item![0].enclosure["@_url"];
    expect(enclosureUrl).toContain("/api/newznab?t=get&id=");
    expect(enclosureUrl.length).toBeLessThan(2000);
    const nzbResponse = await GET(new NextRequest(new URL(enclosureUrl, "http://localhost")));
    const content = await nzbResponse.text();
    const mediaExpectations = {
      schema: "job_spec_v1",
      transport: "mp4",
      audioLanguage: null,
    };
    expect(parseNzbContent(content)).toMatchObject({
      title: release.title,
      url: source.url_video,
      mediaExpectations,
    });
    const queued = await addToQueue(
      new NextRequest("http://localhost/api?mode=addfile&cat=radarr", {
        method: "POST",
        body: content,
      })
    );
    expect(queued.status).toBe(200);
    expect(downloadMocks.addToQueue).toHaveBeenCalledWith(
      source.url_video,
      release.title,
      "radarr",
      mediaExpectations,
      undefined,
      { priority: 0, paused: false, sizeBytes: 1_000_000_000, deduplicateSab: true }
    );
  });
});

describe("Newznab indexer validation", () => {
  it("normalizes ep/episode aliases into one TV search context", async () => {
    const show = {
      id: 12345,
      name: "Example Show",
      germanName: "Beispielserie",
      aliases: [],
      episodes: [],
    };
    showMocks.getShowInfoByTvdbId.mockResolvedValue(show);
    mediathekMocks.fetchSearchResultsById.mockResolvedValue(EMPTY_RSS);

    const response = await GET(
      new NextRequest(
        "http://localhost/api/newznab/api?t=tvsearch&tvdbid=12345&season=02&ep=2&episode=02&limit=25&offset=5"
      )
    );

    expect(response.status).toBe(200);
    const budget = showMocks.getShowInfoByTvdbId.mock.calls[0][1];
    expect(budget.remainingAttempts).toBe(32);
    expect(showMocks.getShowInfoByTvdbId).toHaveBeenCalledWith(12345, budget);
    expect(mediathekMocks.fetchSearchResultsById).toHaveBeenCalledWith(
      show,
      {
        query: null,
        tvdbId: 12345,
        imdbId: null,
        tmdbId: null,
        tvMazeId: null,
        tvRageId: null,
        season: "2",
        episode: "2",
      },
      25,
      5,
      budget,
      []
    );
    expect(await response.text()).toBe(EMPTY_RSS);
  });

  it("rejects conflicting ep and episode aliases before searching", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/newznab?t=tvsearch&q=Example&ep=12&episode=13")
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<error code="201"');
    expect(mediathekMocks.fetchSearchResultsById).not.toHaveBeenCalled();
    expect(mediathekMocks.fetchSearchResultsByString).not.toHaveBeenCalled();
  });

  it("rejects invalid TVDB identities before searching", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/newznab?t=tvsearch&q=Example&tvdbid=12x")
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<error code="201"');
    expect(showMocks.getShowInfoByTvdbId).not.toHaveBeenCalled();
    expect(mediathekMocks.fetchSearchResultsById).not.toHaveBeenCalled();
    expect(mediathekMocks.fetchSearchResultsByString).not.toHaveBeenCalled();
  });

  it("uses the /api alias and keeps ID and coordinates in a text fallback", async () => {
    const context: TvSearchContext = {
      query: "Example Show",
      tvdbId: 12345,
      imdbId: null,
      tmdbId: null,
      tvMazeId: null,
      tvRageId: null,
      season: "2026",
      episode: "9/28",
    };
    showMocks.getShowInfoByTvdbId.mockResolvedValue(null);
    mediathekMocks.fetchSearchResultsByString.mockResolvedValue(EMPTY_RSS);

    const response = await GETApiAlias(
      new NextRequest(
        "http://localhost/api/newznab/api?t=tvsearch&tvdbid=12345&q=Example%20Show&season=2026&ep=09%2F28&episode=9%2F28"
      )
    );

    expect(response.status).toBe(200);
    expect(mediathekMocks.fetchSearchResultsByString).toHaveBeenCalledWith(
      context,
      100,
      0,
      showMocks.getShowInfoByTvdbId.mock.calls[0][1],
      []
    );
    expect(mediathekMocks.fetchSearchResultsById).not.toHaveBeenCalled();
  });

  it("preserves the requested offset in an empty ID-only fallback", async () => {
    showMocks.getShowInfoByTvdbId.mockResolvedValue(null);

    const response = await GET(
      new NextRequest("http://localhost/api/newznab?t=tvsearch&tvdbid=12345&limit=10&offset=7")
    );
    const xml = await response.text();

    expect(response.status).toBe(200);
    expect(xml).toContain('offset="7" total="0"');
    expect(mediathekMocks.fetchSearchResultsByString).not.toHaveBeenCalled();
  });

  it("preserves explicit coordinates through RSS/NZB and keeps the queue-parser boundary", async () => {
    const source: ApiResultItem = {
      channel: "ARD",
      topic: "Example Show",
      title: "Staffel 2 (2/6)",
      description: "Synthetic release identity",
      filmlisteTimestamp: 1_700_000_000,
      duration: 2700,
      size: 1_000_000_000,
      url_website: "https://example.org/show/episode-1",
      url_video: "https://example.org/a--b/~~~.mp4?quality=720p",
      url_video_low: "",
      url_video_hd: "",
    };
    const [release] = generateGenericRssItems(source, "720p");
    const signingKey = await getReleaseSigningKey();
    const rss = withReleaseSigningKey(signingKey, () => convertItemsToRss([release], 100, 0));
    mediathekMocks.fetchSearchResultsByString.mockResolvedValue(rss);

    const searchResponse = await GET(
      new NextRequest("http://localhost/api/newznab/api?t=search&q=Example")
    );
    const searchXml = await searchResponse.text();
    const parsedRss = parseNewznabXml(searchXml);
    const rssItem = parsedRss.rss.channel.item![0];
    const enclosureUrl = rssItem.enclosure["@_url"];
    const downloadResponse = await GET(new NextRequest(`http://localhost${enclosureUrl}`));
    const nzbContent = await downloadResponse.text();
    const queueResponse = await addToQueue(
      new NextRequest("http://localhost/api?mode=addfile&cat=sonarr", {
        method: "POST",
        body: nzbContent,
      })
    );

    expect(searchResponse.status).toBe(200);
    expect(rssItem.title).toBe(release.title);
    expect(release.title).toContain("Example.Show.S02E02");
    expect(enclosureUrl).toContain("/api/newznab?t=get&id=");
    expect(enclosureUrl.length).toBeLessThan(2000);
    expect(rssItem.link).toBe(source.url_video);
    expect(downloadResponse.status).toBe(200);
    expect(downloadResponse.headers.get("content-disposition")).toContain("pingufunk-");
    expect(nzbContent).toContain(`<!-- ${Buffer.from(release.title).toString("base64")} -->`);
    expect(nzbContent).toContain(Buffer.from(source.url_video).toString("base64"));
    const mediaExpectations = {
      schema: "job_spec_v1",
      transport: "mp4",
      audioLanguage: null,
    };
    expect(parseNzbContent(nzbContent)).toMatchObject({
      title: release.title,
      url: source.url_video,
      mediaExpectations,
    });
    expect(queueResponse.status).toBe(200);
    expect(downloadMocks.addToQueue).toHaveBeenCalledWith(
      source.url_video,
      release.title,
      "sonarr",
      mediaExpectations,
      undefined,
      { priority: 0, paused: false, sizeBytes: 1_000_000_000, deduplicateSab: true }
    );
  });

  it("round-trips matched standard and daily TV titles from RSS through the NZB parser", async () => {
    const source: ApiResultItem = {
      channel: "ARD",
      topic: "Example Show",
      title: "März & Heute",
      description: "Synthetic matched episode",
      filmlisteTimestamp: 1_700_000_000,
      duration: 2700,
      size: 1_000_000_000,
      url_website: "https://example.org/show/episode-1",
      url_video: "https://example.org/a--b/~~~.mp4?token=a+b",
      url_video_low: "",
      url_video_hd: "",
    };
    const releases = generateRssItems(
      {
        episode: {
          name: `März & "Heute" + Finale`,
          aired: new Date("2026-03-31T00:00:00Z"),
          runtime: 45,
          seasonNumber: 2026,
          episodeNumber: 12,
        },
        item: source,
        showName: "Example & Show",
        matchedTitle: "Example Show",
        tvdbId: 12345,
      },
      "720p"
    );
    const signingKey = await getReleaseSigningKey();
    mediathekMocks.fetchSearchResultsById.mockResolvedValue(
      withReleaseSigningKey(signingKey, () => convertItemsToRss(releases, 100, 0))
    );
    showMocks.getShowInfoByTvdbId.mockResolvedValue({
      id: 12345,
      name: "Example Show",
      germanName: null,
      aliases: [],
      episodes: [],
    });

    const searchResponse = await GET(
      new NextRequest("http://localhost/api/newznab/api?t=tvsearch&tvdbid=12345&season=2026&ep=12")
    );
    const rss = parseNewznabXml(await searchResponse.text());
    const rssItems = rss.rss.channel.item ?? [];

    expect(searchResponse.status).toBe(200);
    expect(rssItems).toHaveLength(2);
    for (const [index, rssItem] of rssItems.entries()) {
      const title = rssItem.title;
      const enclosureUrl = rssItem.enclosure["@_url"];
      const downloadResponse = await GET(new NextRequest(`http://localhost${enclosureUrl}`));
      const nzbContent = await downloadResponse.text();
      const parsed = parseNzbContent(nzbContent);
      const queueResponse = await addToQueue(
        new NextRequest("http://localhost/api?mode=addfile&cat=sonarr", {
          method: "POST",
          body: nzbContent,
        })
      );

      expect(title).toBe(releases[index].title);
      expect(enclosureUrl).toContain("/api/newznab?t=get&id=");
      expect(downloadResponse.status).toBe(200);
      const mediaExpectations = {
        schema: "job_spec_v1",
        transport: "mp4",
        audioLanguage: null,
      };
      expect(parsed).toMatchObject({ title, url: source.url_video, mediaExpectations });
      expect(queueResponse.status).toBe(200);
      expect(downloadMocks.addToQueue).toHaveBeenLastCalledWith(
        source.url_video,
        title,
        "sonarr",
        mediaExpectations,
        undefined,
        { priority: 0, paused: false, sizeBytes: 1_000_000_000, deduplicateSab: true }
      );
    }
    expect(rssItems[0].title).toContain("S2026E12");
    expect(rssItems[1].title).toContain("2026-03-31");
  });

  it("returns an HTTP 503 Newznab XML error when the search owner rejects", async () => {
    mediathekMocks.fetchSearchResultsByString.mockRejectedValue(
      new Error("synthetic provider failure")
    );

    const response = await GET(
      new NextRequest("http://localhost/api/newznab/api?t=search&q=Example")
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toContain("application/xml");
    expect(await response.text()).toContain('<error code="900"');
  });

  it("routes t=movie text queries through provider-aware movie search", async () => {
    mediathekMocks.fetchMovieSearchByQuery.mockResolvedValue(EMPTY_RSS);
    const response = await GET(
      new NextRequest("http://localhost/api/newznab/api?t=movie&q=Rundschau&limit=20&offset=5")
    );
    expect(mediathekMocks.fetchMovieSearchByQuery).toHaveBeenCalledWith(
      "Rundschau",
      20,
      5,
      expect.anything(),
      []
    );
    expect(await response.text()).toBe(EMPTY_RSS);
  });
  it("routes the Radarr sync request to the movie Recent owner and emits a movie validation item on empty page 0", async () => {
    const response = await GET(
      new NextRequest(
        "http://localhost/api/newznab/api?t=search&extended=1&cat=2040,2030,2000&apikey=test&limit=100&offset=0"
      )
    );
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/xml");
    expect(body).toContain('total="1"');
    expect(body).toContain("Pingufunk.Validation.2026.1080p.WEB.h264-TEST");
    expect(body).toContain("Movies &gt; HD");
    expect(body).toContain('name="category" value="2000"');
    expect(body).toContain('name="category" value="2040"');
    expect(body).not.toContain('name="category" value="5000"');
    expect(mediathekMocks.fetchMovieSearchForRssSync).toHaveBeenCalledWith(
      100,
      0,
      expect.anything(),
      ["2040", "2030", "2000"]
    );
    expect(mediathekMocks.fetchSearchResultsForRssSync).not.toHaveBeenCalled();
  });

  it("returns a TV-category result for a Sonarr sync request", async () => {
    const response = await GET(
      new NextRequest(
        "http://localhost/api/newznab/api?t=search&cat=5040,5030,5000&limit=100&offset=0"
      )
    );
    const body = await response.text();

    expect(body).toContain('total="1"');
    expect(body).toContain('name="category" value="5040"');
    expect(body).toContain('name="category" value="5030"');
    expect(body).toContain('name="category" value="5000"');
    expect(body).not.toContain('name="category" value="2000"');
  });

  it("provides both parent categories when the client does not request categories", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/newznab/api?t=search&limit=100&offset=0")
    );
    const body = await response.text();

    expect(body).toContain('name="category" value="2000"');
    expect(body).toContain('name="category" value="5000"');
  });

  it("returns real RSS results unchanged", async () => {
    const rss = `<?xml version="1.0"?><rss><channel><newznab:response offset="0" total="1"/><item><title>Real result</title></item></channel></rss>`;
    mediathekMocks.fetchMovieSearchForRssSync.mockResolvedValue(rss);

    const response = await GET(
      new NextRequest("http://localhost/api/newznab/api?t=search&cat=2000")
    );

    await expect(response.text()).resolves.toBe(rss);
  });

  it("matches movie categories exactly and returns honest empty XML for unpopulated categories", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/newznab/api?t=search&q=Test&cat=12000")
    );
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('total="0"');
    expect(mediathekMocks.fetchMovieSearchByQuery).not.toHaveBeenCalled();
    expect(mediathekMocks.fetchSearchResultsByString).not.toHaveBeenCalled();
  });

  it("emits a movie validation release on empty t=movie RSS at offset=0 and stays empty at offset>0 (R3.3)", async () => {
    const page0 = await GET(
      new NextRequest("http://localhost/api/newznab/api?t=movie&limit=100&offset=0")
    );
    const page0Body = await page0.text();

    expect(page0.status).toBe(200);
    expect(page0Body).toContain('total="1"');
    expect(page0Body).toContain("Pingufunk.Validation.2026.1080p.WEB.h264-TEST");
    expect(page0Body).toContain("pingufunk-validation-movie");
    expect(page0Body).toContain("Movies &gt; HD");
    expect(page0Body).toContain('name="category" value="2000"');
    expect(page0Body).toContain('name="category" value="2040"');
    expect(page0Body).not.toContain('name="category" value="5000"');
    expect(extractRssReleaseTitles(page0Body)).toEqual([]);
    expect(mediathekMocks.fetchMovieSearchForRssSync).toHaveBeenCalledWith(
      100,
      0,
      expect.anything(),
      []
    );

    const page1 = await GET(
      new NextRequest("http://localhost/api/newznab/api?t=movie&limit=100&offset=100")
    );
    const page1Body = await page1.text();
    expect(page1Body).toContain('total="0"');
    expect(page1Body).not.toContain("<item>");
  });

  it("fast-paths t=movie&cat=5000 to empty XML, populates <server url>, accepts rageid=, and serves rich t=details (R3.3)", async () => {
    // 1. Domain mismatch fast-path: t=movie restricted to TV category 5000 never calls orchestrators
    const wrongDomain = await GET(
      new NextRequest("http://localhost/api/newznab?t=movie&cat=5000&q=Tatort")
    );
    expect(wrongDomain.status).toBe(200);
    expect(await wrongDomain.text()).toContain('total="0"');
    expect(mediathekMocks.fetchMovieSearchByQuery).not.toHaveBeenCalled();
    expect(mediathekMocks.fetchSearchResultsByString).not.toHaveBeenCalled();

    // 2. <caps> populates <server url="..."/> and omits unproduced categories & dead genre param
    const capsResp = await GET(
      new NextRequest("https://indexer.example.invalid/api/newznab?t=caps")
    );
    const capsXml = await capsResp.text();
    expect(capsXml).toContain('url="https://indexer.example.invalid"');
    expect(capsXml).toContain('supportedParams="q,imdbid,tmdbid,year"');
    expect(capsXml).not.toContain("genre");
    expect(capsXml).not.toContain('id="6000"');

    // 3. rageid= alias resolves tvRageId; conflicting rid + rageid returns <error code="201"/>
    showMocks.resolveSeries.mockResolvedValueOnce({
      id: 77777,
      name: "Daily Show",
      germanName: "Tagesmagazin",
      aliases: [],
      episodes: [],
    });
    mediathekMocks.fetchSearchResultsById.mockResolvedValueOnce(EMPTY_RSS);
    const rageResp = await GET(
      new NextRequest("http://localhost/api/newznab?t=tvsearch&rageid=4321&season=1&ep=2")
    );
    expect(rageResp.status).toBe(200);
    expect(showMocks.resolveSeries).toHaveBeenCalledWith(
      expect.objectContaining({ tvRageId: 4321 }),
      expect.anything()
    );

    const conflictResp = await GET(
      new NextRequest("http://localhost/api/newznab?t=tvsearch&rid=100&rageid=200")
    );
    expect(conflictResp.status).toBe(200);
    expect(await conflictResp.text()).toContain('<error code="201"');

    // 4. Rich t=details preserves broadcastAt pubDate, real guid, comments, codecs & IDs + topic dedupe
    const signingKey = await getReleaseSigningKey();
    const broadcastAt = 1_710_000_000;
    const expectedPubDate = new Date(broadcastAt * 1000).toUTCString();
    const item: ApiResultItem = {
      channel: "ARTE",
      topic: "Tatort",
      title: "Tatort - Der Fall",
      description: "",
      filmlisteTimestamp: 1_790_000_000,
      contentDates: { broadcastAt, catalogueUpdatedAt: 1_790_000_000 },
      duration: 5400,
      size: 1_800_000_000,
      url_website: "https://www.arte.tv/de/videos/tatort-der-fall",
      url_video: "https://cdn.example.invalid/tatort.mp4",
      url_video_hd: "https://cdn.example.invalid/tatort-1080.mp4",
      url_video_low: "",
      audioLanguage: "deu",
      sourceAudioTracks: [
        { language: "deu", kind: "standard", url: "https://cdn.example.invalid/tatort-1080.mp4" },
        {
          language: "fra",
          kind: "original",
          url: "https://cdn.example.invalid/tatort-ov.mp4",
        },
      ],
      sourceMediaCodecs: { videoCodec: "hevc", audioCodec: "eac3", audioChannels: "5.1" },
      sourceVideoDimensions: [
        { url: "https://cdn.example.invalid/tatort-1080.mp4", width: 1920, height: 1080 },
      ],
    };

    const generic = generateGenericRssItems(item, "1080p", "tv", { includeOriginalAudio: true });
    expect(generic).toHaveLength(1);
    expect(generic[0].title).toBe("Tatort.-.Der.Fall.GERMAN.DL.1080p.WEB.DDP5.1.HEVC-MEDiATHEK");
    expect(generic[0].pubDate).toBe(expectedPubDate);

    const matched = generateRssItems(
      {
        tvdbId: 83214,
        tmdbId: 4000,
        imdbId: "tt0806910",
        showName: "Tatort",
        matchedTitle: "Tatort",
        episode: {
          name: "Der Fall",
          seasonNumber: 2024,
          episodeNumber: 5,
          aired: new Date("2024-03-09T20:15:00Z"),
          runtime: 90,
        },
        item,
      },
      "1080p",
      { includeOriginalAudio: true }
    );
    expect(matched).toHaveLength(2);
    expect(matched[0].title).toBe(
      "Tatort.S2024E05.Der.Fall.GERMAN.DL.1080p.WEB.DDP5.1.HEVC-MEDiATHEK"
    );
    expect(matched[0].pubDate).toBe(expectedPubDate);
    expect(matched[0].attributes).toContainEqual({ name: "video", value: "hevc" });
    expect(matched[0].attributes).toContainEqual({ name: "audio", value: "eac3" });
    expect(matched[0].attributes).toContainEqual({ name: "category", value: "5090" });

    // R4.4a: HLS CHANNELS="6" on SourceAudioTrack (without explicit sourceMediaCodecs) tags DD5.1 + ac3.
    const surroundItem: ApiResultItem = {
      ...item,
      sourceMediaCodecs: undefined,
      sourceAudioTracks: [
        {
          language: "deu",
          kind: "standard",
          channels: 6,
          url: "https://cdn.example.invalid/tatort-51.m3u8",
        },
      ],
    };
    const surroundRelease = generateGenericRssItems(surroundItem, "1080p", "tv");
    expect(surroundRelease[0].title).toContain(".1080p.WEB.DD5.1.h264-MEDiATHEK");
    expect(surroundRelease[0].attributes).toContainEqual({ name: "audio", value: "ac3" });

    const enclosureUrl = withReleaseSigningKey(signingKey, () => matched[0].enclosure.url);
    const token = new URL(enclosureUrl, "http://localhost").searchParams.get("id");
    expect(token).toBeTruthy();

    const detailsResp = await GET(
      new NextRequest(`http://localhost/api/newznab?t=details&id=${encodeURIComponent(token!)}`)
    );
    expect(detailsResp.status).toBe(200);
    const detailsXml = await detailsResp.text();
    expect(detailsXml).toContain(`<guid isPermaLink="false">${matched[0].guid.value}</guid>`);
    expect(detailsXml).toContain(`<pubDate>${expectedPubDate}</pubDate>`);
    expect(detailsXml).toContain(`<comments>${item.url_website}</comments>`);
    expect(detailsXml).toContain('name="tvdbid" value="83214"');
    expect(detailsXml).toContain('name="tmdbid" value="4000"');
    expect(detailsXml).toContain('name="imdbid" value="tt0806910"');
    expect(detailsXml).toContain('name="season" value="2024"');
    expect(detailsXml).toContain('name="episode" value="05"');
    expect(detailsXml).toContain('name="resolution" value="1080p"');
    expect(detailsXml).toContain('name="video" value="hevc"');
    expect(detailsXml).toContain('name="audio" value="eac3"');
  });
});

describe("A5.6 Newznab protocol completeness, XML errors, optional API key & stateless t=get", () => {
  it("resolves tvsearch via external series IDs (imdbid, tmdbid, tvmazeid, rid)", async () => {
    const show = {
      id: 77777,
      name: "Daily Show",
      germanName: "Tagesmagazin",
      seriesType: "daily" as const,
      imdbId: "tt1234567",
      tmdbId: 54321,
      tvMazeId: 9876,
      tvRageId: 4321,
      aliases: [],
      episodes: [],
    };
    showMocks.resolveSeries.mockResolvedValue(show);
    mediathekMocks.fetchSearchResultsById.mockResolvedValue(EMPTY_RSS);

    for (const [param, field, expected] of [
      ["imdbid=1234567", "imdbId", "tt1234567"],
      ["tmdbid=54321", "tmdbId", 54321],
      ["tvmazeid=9876", "tvMazeId", 9876],
      ["rid=4321", "tvRageId", 4321],
    ] as const) {
      showMocks.resolveSeries.mockClear();
      mediathekMocks.fetchSearchResultsById.mockClear();
      const response = await GET(
        new NextRequest(`http://localhost/api/newznab?t=tvsearch&${param}&season=1&ep=2`)
      );
      expect(response.status).toBe(200);
      expect(showMocks.resolveSeries).toHaveBeenCalledWith(
        expect.objectContaining({ [field]: expected }),
        expect.anything()
      );
      expect(mediathekMocks.fetchSearchResultsById).toHaveBeenCalledWith(
        show,
        expect.objectContaining({ tvdbId: 77777, [field]: expected }),
        100,
        0,
        expect.anything(),
        []
      );
    }
  });

  it("serves both Movie and TV domains for mixed cat=2000,5000 requests and returns honest empty XML for cat=3000", async () => {
    const mixedRss = `<?xml version="1.0"?><rss><channel><newznab:response offset="0" total="2"/><item><title>Mixed</title></item></channel></rss>`;
    mediathekMocks.fetchMixedSearchByQuery.mockResolvedValue(mixedRss);

    const mixedResp = await GET(
      new NextRequest("http://localhost/api/newznab?t=search&cat=2000,5000&q=Tatort")
    );
    expect(mixedResp.status).toBe(200);
    expect(await mixedResp.text()).toBe(mixedRss);
    expect(mediathekMocks.fetchMixedSearchByQuery).toHaveBeenCalledWith("Tatort", 100, 0, [
      "2000",
      "5000",
    ]);

    const audioResp = await GET(
      new NextRequest("http://localhost/api/newznab?t=search&cat=3000&q=Music")
    );
    expect(audioResp.status).toBe(200);
    const audioBody = await audioResp.text();
    expect(audioBody).toContain('total="0"');
    expect(audioBody).not.toContain("<item>");
  });

  it("never emits a validation release when offset > 0", async () => {
    mediathekMocks.fetchSearchResultsForRssSync.mockResolvedValue(EMPTY_RSS);
    const response = await GET(
      new NextRequest("http://localhost/api/newznab?t=search&cat=5000&limit=100&offset=100")
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('total="0"');
    expect(body).not.toContain("pingufunk-validation");
  });

  it("emits standard XML error codes for unknown functions, unavailable functions, bad output format and bad t=get tokens", async () => {
    const unknownFn = await GET(new NextRequest("http://localhost/api/newznab?t=bogus"));
    expect(unknownFn.status).toBe(200);
    expect(await unknownFn.text()).toContain('<error code="202"');

    const musicFn = await GET(new NextRequest("http://localhost/api/newznab?t=music"));
    expect(musicFn.status).toBe(200);
    expect(await musicFn.text()).toContain('<error code="203"');

    const badFormat = await GET(new NextRequest("http://localhost/api/newznab?t=caps&o=json"));
    expect(badFormat.status).toBe(200);
    expect(await badFormat.text()).toContain('<error code="201"');

    const missingId = await GET(new NextRequest("http://localhost/api/newznab?t=get"));
    expect(missingId.status).toBe(200);
    expect(await missingId.text()).toContain('<error code="200"');

    const badToken = await GET(
      new NextRequest("http://localhost/api/newznab?t=get&id=not-a-valid-token")
    );
    expect(badToken.status).toBe(200);
    expect(await badToken.text()).toContain('<error code="300"');

    // Deflate bomb (>8192 decompressed bytes) must be rejected cleanly with <error code="300"/>
    const { deflateRawSync } = await import("node:zlib");
    const bombPayload = Buffer.alloc(32_768, "A");
    const bombToken = deflateRawSync(bombPayload).toString("base64url");
    const bombResp = await GET(
      new NextRequest(`http://localhost/api/newznab?t=get&id=${encodeURIComponent(bombToken)}`)
    );
    expect(bombResp.status).toBe(200);
    expect(await bombResp.text()).toContain('<error code="300"');
  });

  it("enforces optional PINGUFUNK_API_KEY fail-closed without leaking the secret and keeps t=caps public", async () => {
    const secret = "super-secret-pingufunk-key-9911";
    process.env.PINGUFUNK_API_KEY = secret;
    try {
      const caps = await GET(new NextRequest("http://localhost/api/newznab?t=caps"));
      expect(caps.status).toBe(200);
      expect(await caps.text()).toContain("<categories>");

      const denied = await GET(
        new NextRequest("http://localhost/api/newznab?t=search&apikey=wrong-key")
      );
      expect(denied.status).toBe(200);
      const deniedBody = await denied.text();
      expect(deniedBody).toContain('<error code="100"');
      expect(deniedBody).not.toContain(secret);

      // Conflicting header + query credentials must fail closed
      const conflictingAuth = await GET(
        new NextRequest(`http://localhost/api/newznab?t=search&cat=3000&apikey=${secret}`, {
          headers: { "X-Api-Key": "wrong-header" },
        })
      );
      expect(conflictingAuth.status).toBe(200);
      expect(await conflictingAuth.text()).toContain('<error code="100"');

      const allowedHeader = await GET(
        new NextRequest("http://localhost/api/newznab?t=search&cat=3000", {
          headers: { "X-Api-Key": secret },
        })
      );
      expect(allowedHeader.status).toBe(200);
      expect(await allowedHeader.text()).toContain('total="0"');

      // Misconfigured secret file must fail closed with HTTP 503 <error code="900"/>
      delete process.env.PINGUFUNK_API_KEY;
      process.env.PINGUFUNK_API_KEY_FILE = "/nonexistent/pingufunk-api-key.secret";
      const misconfigured = await GET(new NextRequest("http://localhost/api/newznab?t=search"));
      expect(misconfigured.status).toBe(503);
      expect(await misconfigured.text()).toContain('<error code="900"');
    } finally {
      delete process.env.PINGUFUNK_API_KEY;
      delete process.env.PINGUFUNK_API_KEY_FILE;
    }
  });

  it("serves stateless t=get and t=details under PINGUFUNK_WRITES_ENABLED=0 and preserves legacy fake_nzb_download", async () => {
    const prevWrites = process.env.PINGUFUNK_WRITES_ENABLED;
    process.env.PINGUFUNK_WRITES_ENABLED = "0";
    try {
      const source: ApiResultItem = {
        channel: "ARD",
        topic: "Krimi",
        title: "Episode 1",
        description: "Test",
        filmlisteTimestamp: 1_700_000_000,
        duration: 2700,
        size: 0, // HLS/YouTube unknown byte size
        bandwidthBps: 4_000_000,
        audioLanguage: "deu",
        subtitleLanguages: ["deu", "fra"],
        sourceVideoDimensions: [
          { url: "https://example.org/krimi/1.m3u8", width: 1920, height: 1080 },
        ],
        url_website: "https://example.org/krimi/1",
        url_video: "",
        url_video_low: "",
        url_video_hd: "https://example.org/krimi/1.m3u8",
      };
      const items = generateRssItems(
        {
          episode: {
            name: "Auftakt",
            aired: new Date("2026-04-01T00:00:00Z"),
            runtime: 45,
            seasonNumber: 1,
            episodeNumber: 3,
          },
          item: source,
          showName: "Krimi",
          matchedTitle: "Krimi",
          tvdbId: 11111,
          seriesType: "daily",
          imdbId: "tt0011111",
          tmdbId: 22222,
          tvMazeId: 33333,
          tvRageId: 44444,
        },
        "1080p"
      );
      // Daily seriesType generates both standard and daily titles even when seasonNumber <= 1950
      expect(items).toHaveLength(2);
      expect(items[0].title).toContain("S01E03");
      expect(items[1].title).toContain("2026-04-01");

      // Realistic HLS size estimation (> 0, no length="0" trap) + complete Newznab attributes
      expect(items[0].enclosure.length).toBeGreaterThan(1_000_000);
      const attrMap = new Map<string, string[]>();
      for (const a of items[0].attributes) {
        const list = attrMap.get(a.name) ?? [];
        list.push(a.value);
        attrMap.set(a.name, list);
      }
      expect(attrMap.get("episode")).toEqual(["03"]);
      expect(attrMap.get("season")).toEqual(["01"]);
      expect(attrMap.get("tvdbid")).toEqual(["11111"]);
      expect(attrMap.get("tmdbid")).toEqual(["22222"]);
      expect(attrMap.get("imdb")).toEqual(["0011111"]);
      expect(attrMap.get("imdbid")).toEqual(["tt0011111"]);
      expect(attrMap.get("tvmazeid")).toEqual(["33333"]);
      expect(attrMap.get("rageid")).toEqual(["44444"]);
      expect(attrMap.get("language")).toEqual(["German"]);
      expect(attrMap.get("subs")).toEqual(["German,French"]);
      expect(Number(attrMap.get("size")?.[0])).toBeGreaterThan(1_000_000);
      expect(attrMap.get("category")).not.toContain("2000");
      expect(attrMap.get("category")).toContain("5040");

      const signingKey = await getReleaseSigningKey();
      // Exact category filtering via convertItemsToRss (5040 matches, 5030 filters out)
      expect(
        withReleaseSigningKey(signingKey, () => convertItemsToRss(items, 100, 0, ["5040"]))
      ).toContain('total="2"');
      expect(
        withReleaseSigningKey(signingKey, () => convertItemsToRss(items, 100, 0, ["5030"]))
      ).toContain('total="0"');

      // Stateless HMAC-signed t=get, t=details, and fake_nzb_download
      const enclosureUrl = withReleaseSigningKey(signingKey, () => items[0].enclosure.url);
      const parsedUrl = new URL(enclosureUrl, "http://localhost");
      const token = parsedUrl.searchParams.get("id")!;
      expect(token.startsWith("v2.")).toBe(true);
      expect(enclosureUrl.length).toBeLessThan(2000);

      const getResp = await GET(new NextRequest(`http://localhost${enclosureUrl}`));
      expect(getResp.status).toBe(200);
      const nzb = await getResp.text();
      expect(nzb).toContain('<meta type="language">German</meta>');

      const detailsResp = await GET(
        new NextRequest(`http://localhost/api/newznab?t=details&id=${encodeURIComponent(token)}`)
      );
      expect(detailsResp.status).toBe(200);
      const detailsXml = await detailsResp.text();
      expect(detailsXml).toContain(items[0].title);
      expect(detailsXml).toContain('name="language" value="German"');

      // Tampered or unsigned v1 tokens fail closed with Newznab <error code="300"/>
      const [ver, payload, sig] = token.split(".");
      const tamperedSig = `${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`;
      const tamperedResp = await GET(
        new NextRequest(
          `http://localhost/api/newznab?t=get&id=${encodeURIComponent(`${ver}.${payload}.${tamperedSig}`)}`
        )
      );
      expect(tamperedResp.status).toBe(200);
      expect(await tamperedResp.text()).toContain('code="300"');

      // fake_nzb_download accepts signed v2 id=... tokens
      const signedCompatResp = await downloadNzb(
        new NextRequest(
          `http://localhost/api/newznab/fake_nzb_download?id=${encodeURIComponent(token)}`
        )
      );
      expect(signedCompatResp.status).toBe(200);
      expect(parseNzbContent(await signedCompatResp.text())?.url).toBe(source.url_video_hd);

      // Legacy unsigned fake_nzb_download?encodedUrl=... is rejected fail-closed with <error code="300"/> (R1.3)
      const legacyUrl =
        "http://localhost/api/newznab/fake_nzb_download?" +
        new URLSearchParams({
          encodedUrl: Buffer.from(source.url_video_hd).toString("base64"),
          encodedTitle: Buffer.from(items[0].title).toString("base64"),
        }).toString();
      const legacyResp = await downloadNzb(new NextRequest(legacyUrl));
      expect(legacyResp.status).toBe(200);
      expect(await legacyResp.text()).toContain('code="300"');

      // Misconfigured PINGUFUNK_TOKEN_SECRET_FILE fails closed with HTTP 503 <error code="900"/>
      process.env.PINGUFUNK_TOKEN_SECRET_FILE = "/nonexistent/pingufunk-token-secret";
      try {
        const misconfGet = await GET(new NextRequest(`http://localhost${enclosureUrl}`));
        expect(misconfGet.status).toBe(503);
        expect(await misconfGet.text()).toContain('code="900"');
        const misconfCompat = await downloadNzb(
          new NextRequest(
            `http://localhost/api/newznab/fake_nzb_download?id=${encodeURIComponent(token)}`
          )
        );
        expect(misconfCompat.status).toBe(503);
        expect(await misconfCompat.text()).toContain('code="900"');
      } finally {
        delete process.env.PINGUFUNK_TOKEN_SECRET_FILE;
      }
    } finally {
      if (prevWrites === undefined) delete process.env.PINGUFUNK_WRITES_ENABLED;
      else process.env.PINGUFUNK_WRITES_ENABLED = prevWrites;
    }
  });

  it("propagates query apikey to own enclosures on subpath origins without leaking to foreign/validation URLs or logs (R1.1)", async () => {
    const secret = "enclosure-secret-key-5519";
    const prevPublic = process.env.PINGUFUNK_PUBLIC_URL;
    process.env.PINGUFUNK_API_KEY = secret;
    process.env.PINGUFUNK_PUBLIC_URL = "https://media.example.invalid/pingufunk";
    try {
      const source: ApiResultItem = {
        channel: "ARD",
        topic: "Krimi",
        title: "Staffel 1 (1/4)",
        description: "Synthetic",
        filmlisteTimestamp: 1_700_000_000,
        duration: 2700,
        size: 800_000_000,
        audioLanguage: "deu",
        sourceVideoDimensions: [
          { url: "https://example.invalid/krimi.mp4?quality=720p", width: 1280, height: 720 },
        ],
        url_website: "https://example.invalid/krimi",
        url_video: "https://example.invalid/krimi.mp4?quality=720p",
        url_video_low: "",
        url_video_hd: "",
      };
      const [release] = generateGenericRssItems(source, "720p", "tv");
      mediathekMocks.fetchSearchResultsByString.mockImplementation(async () =>
        convertItemsToRss([release], 100, 0)
      );

      // 1. Authenticated via ?apikey=... -> enclosure URL carries subpath + &apikey= and direct GET succeeds
      const queryAuthResp = await GET(
        new NextRequest(`http://localhost/api/newznab?t=search&q=Krimi&apikey=${secret}`)
      );
      expect(queryAuthResp.status).toBe(200);
      const parsedQuery = parseNewznabXml(await queryAuthResp.text());
      const enclosureUrl = parsedQuery.rss.channel.item![0].enclosure["@_url"];
      expect(enclosureUrl).toMatch(/^https:\/\/media\.example\.invalid\/pingufunk\/api\/newznab\?/);
      expect(new URL(enclosureUrl).searchParams.get("apikey")).toBe(secret);

      const nzbResp = await GET(
        new NextRequest(`http://localhost/api/newznab${new URL(enclosureUrl).search}`)
      );
      expect(nzbResp.status).toBe(200);
      expect(nzbResp.headers.get("content-type")).toContain("application/x-nzb");

      // 2. t=details preserves positive sizeBytes, accurate category IDs and query apikey
      const token = new URL(enclosureUrl).searchParams.get("id")!;
      const detailsResp = await GET(
        new NextRequest(
          `http://localhost/api/newznab?t=details&id=${encodeURIComponent(token)}&apikey=${secret}`
        )
      );
      expect(detailsResp.status).toBe(200);
      const detailsXml = await detailsResp.text();
      const parsedDetails = parseNewznabXml(detailsXml);
      const detailsItem = parsedDetails.rss.channel.item![0];
      expect(Number(detailsItem.enclosure["@_length"])).toBe(800_000_000);
      expect(new URL(detailsItem.enclosure["@_url"]).searchParams.get("apikey")).toBe(secret);
      expect(detailsXml).toContain('name="size" value="800000000"');
      expect(detailsXml).toContain('name="category" value="5040"');

      // 3. Token without `sz` and with `Movies > SD` maps to SD categories (2030) and length="0"
      const { encodeReleaseToken } = await import("@/protocol/nzb-release");
      const activeKey = await getReleaseSigningKey();
      const sdLegacyToken = encodeReleaseToken(
        {
          title: "Old.Film.576p.WEB-ARD",
          url: "https://example.invalid/old-film.mp4",
          category: "Movies > SD",
        },
        activeKey
      );
      const sdDetailsResp = await GET(
        new NextRequest(
          `http://localhost/api/newznab?t=details&id=${encodeURIComponent(sdLegacyToken)}&apikey=${secret}`
        )
      );
      const sdXml = await sdDetailsResp.text();
      expect(sdXml).toContain('length="0"');
      expect(sdXml).toContain('name="category" value="2030"');
      expect(sdXml).not.toContain('name="category" value="2040"');

      // 4. Authenticated via X-Api-Key header ONLY -> enclosure URL must NOT contain &apikey=
      const headerAuthResp = await GET(
        new NextRequest("http://localhost/api/newznab?t=search&q=Krimi", {
          headers: { "X-Api-Key": secret },
        })
      );
      expect(headerAuthResp.status).toBe(200);
      const headerXml = await headerAuthResp.text();
      expect(headerXml).not.toContain("apikey=");
      expect(headerXml).not.toContain(secret);

      // 5. Validation RSS (`example.invalid`) NEVER receives &apikey=
      mediathekMocks.fetchSearchResultsForRssSync.mockResolvedValue(EMPTY_RSS);
      const valResp = await GET(
        new NextRequest(`http://localhost/api/newznab?t=search&cat=5000&apikey=${secret}`)
      );
      const valXml = await valResp.text();
      expect(valXml).toContain("https://example.invalid/pingufunk-validation.nzb");
      expect(valXml).not.toContain("apikey=");
      expect(valXml).not.toContain(secret);

      // 6. Diagnostics / activity ring buffer never leaks the API key
      const diagJson = JSON.stringify(
        await (await getDiagnostics(new NextRequest("http://localhost/api/diagnostics"))).json()
      );
      expect(diagJson).not.toContain(secret);
    } finally {
      delete process.env.PINGUFUNK_API_KEY;
      if (prevPublic === undefined) delete process.env.PINGUFUNK_PUBLIC_URL;
      else process.env.PINGUFUNK_PUBLIC_URL = prevPublic;
    }
  });

  it("omits false h264/aac codec claims on YouTube items and returns honest empty XML for t=tvsearch&cat=2000 (R1.1)", async () => {
    const ytSource: ApiResultItem = {
      channel: "YouTube",
      topic: "Show",
      title: "Folge 1",
      description: "Synthetic YouTube",
      filmlisteTimestamp: 1_700_000_000,
      duration: 2700,
      size: 0,
      sourceProviderId: "youtube",
      sourceVideoDimensions: [
        { url: "https://www.youtube.com/watch?v=abc12345678", width: 1920, height: 1080 },
      ],
      url_website: "https://www.youtube.com/watch?v=abc12345678",
      url_video: "",
      url_video_low: "",
      url_video_hd: "https://www.youtube.com/watch?v=abc12345678",
    };
    const [ytItem] = generateGenericRssItems(ytSource, "1080p", "tv");
    const attrNames = ytItem.attributes.map((a) => a.name);
    expect(attrNames).toContain("resolution");
    expect(attrNames).not.toContain("video");
    expect(attrNames).not.toContain("audio");

    const tvWithMovieCat = await GET(
      new NextRequest("http://localhost/api/newznab?t=tvsearch&cat=2000&limit=100&offset=0")
    );
    expect(tvWithMovieCat.status).toBe(200);
    const body = await tvWithMovieCat.text();
    expect(body).toContain('total="0"');
    expect(body).not.toContain("pingufunk-validation");
    expect(mediathekMocks.fetchSearchResultsForRssSync).not.toHaveBeenCalled();
  });

  it("blocks cross-site CSRF against SAB POST and mutating GET while rejecting legacy private/loopback NZB URLs (CWE-352, CWE-918)", async () => {
    const { decodeReleaseToken, encodeReleaseToken } = await import("@/protocol/nzb-release");
    const { releaseSourceAdmission } = await import("@/downloads/source-enqueue");

    const publicNzb = `<?xml version="1.0"?><nzb><!-- ${Buffer.from("Public.Title").toString("base64")} --><!-- https://cdn.ardmediathek.de/video.mp4 --></nzb>`;

    // 1. Cross-site text/plain form POST to SAB addfile is rejected with 403 before parsing/enqueueing.
    const csrfPost = await addToQueue(
      new NextRequest("http://pingufunk.lan:6767/api/download?mode=addfile&cat=sonarr", {
        method: "POST",
        headers: {
          Host: "pingufunk.lan:6767",
          "Content-Type": "text/plain",
          Origin: "https://evil.example",
          "Sec-Fetch-Site": "cross-site",
        },
        body: publicNzb,
      })
    );
    expect(csrfPost.status).toBe(403);
    expect(await csrfPost.json()).toMatchObject({ status: false });
    expect(downloadMocks.addToQueue).not.toHaveBeenCalled();

    // 2. Cross-site mutating SAB GET is blocked with 403 while read-only mode=version stays accessible.
    const csrfGetPause = await sabGet(
      new NextRequest("http://pingufunk.lan:6767/api?mode=pause", {
        method: "GET",
        headers: {
          Host: "pingufunk.lan:6767",
          "Sec-Fetch-Site": "cross-site",
          Referer: "https://evil.example/attack",
        },
      })
    );
    expect(csrfGetPause.status).toBe(403);
    const versionRes = await sabGet(
      new NextRequest("http://pingufunk.lan:6767/api?mode=version", {
        headers: { Host: "pingufunk.lan:6767", "Sec-Fetch-Site": "cross-site" },
      })
    );
    expect(versionRes.status).toBe(200);

    // 3. Legacy NZBs and release tokens targeting loopback/private/metadata/internal hosts fail closed in production mode.
    vi.stubEnv("VITEST", "");
    try {
      for (const unsafeUrl of [
        "http://127.0.0.1:8989/api/v3/system/status",
        "http://localhost:6767/api/settings",
        "http://[::1]:6767/",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/internal.mp4",
        "http://sonarr:8989/feed",
        "http://metadata.google.internal/computeMetadata/v1/",
        "https://user:secret@cdn.ardmediathek.de/video.mp4",
      ]) {
        const legacyNzb = `<?xml version="1.0"?><nzb><!-- ${Buffer.from("Attack.S01E01").toString("base64")} --><!-- ${unsafeUrl} --></nzb>`;
        expect(parseNzbContent(legacyNzb), unsafeUrl).toBeNull();
        const encoded = encodeReleaseToken(
          { title: "Attack.S01E01", url: unsafeUrl },
          Buffer.alloc(32, 0x77)
        );
        expect(decodeReleaseToken(encoded, Buffer.alloc(32, 0x77)), unsafeUrl).toBeNull();
        expect(() => releaseSourceAdmission(unsafeUrl), unsafeUrl).toThrow(
          "Unsupported or private download URL"
        );
        const res = await addToQueue(
          new NextRequest("http://pingufunk.lan:6767/api/download?mode=addfile&cat=sonarr", {
            method: "POST",
            body: legacyNzb,
          })
        );
        expect(res.status, unsafeUrl).toBe(400);
      }
      expect(downloadMocks.addToQueue).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("O4.1 compact Newznab search/rejection activity log & SSE streaming", () => {
  it("extracts up to 3 item titles without channel title or synthetic validation items and formats decision detail <= 240 chars", () => {
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">
  <channel>
    <title>Pingufunk</title>
    <newznab:response offset="0" total="4"/>
    <item><title>M&#228;rz &amp; &quot;Heute&quot; &#x27;26.S01E01.1080p-ARD</title></item>
    <item><title><![CDATA[Show & Title <HD>.S01E02.1080p-ZDF]]></title></item>
    <item><title>Literal &amp;quot;Entity&amp;quot;.S01E03.720p-ARTE</title></item>
    <item><title>Fourth.Item.Ignored.S01E04.1080p-ARD</title></item>
  </channel>
</rss>`;

    expect(extractRssReleaseTitles(sampleXml)).toEqual([
      'März & "Heute" \'26.S01E01.1080p-ARD',
      "Show & Title <HD>.S01E02.1080p-ZDF",
      "Literal &quot;Entity&quot;.S01E03.720p-ARTE",
    ]);
    expect(extractRssReleaseTitles(sampleXml, 2)).toHaveLength(2);
    expect(extractRssReleaseTitles(getValidationRss(["5000"]))).toEqual([]);
    expect(extractRssReleaseTitles(EMPTY_RSS)).toEqual([]);

    // Sanitizes direct output (stripping control XML entities, URLs and secrets), skips self-closing
    // <item /> / <title /> tags, and backfills item 4 when an earlier item sanitizes to empty.
    const trickyXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>Pingufunk</title>
  <item />
  <item><title>https://cdn.example.invalid/only-url.mp4?apikey=drop1</title></item>
  <item><title /><title>First&#x1b;&#7;.Release apikey=leak1&amp;token=leak2</title></item>
  <item><title>Second.Release //cdn.example.invalid/stream.m3u8</title></item>
  <item><title>Third.Release x-api-key=leak3</title></item>
  <item><title>Fourth.Release.OverLimit</title></item>
</channel></rss>`;
    expect(extractRssReleaseTitles(trickyXml, 3)).toEqual([
      "First.Release",
      "Second.Release",
      "Third.Release",
    ]);

    expect(formatSearchDecisionDetail([])).toBeUndefined();
    expect(
      formatSearchDecisionDetail([
        { stage: "catalogue", reason: "catalogue_empty", evidence: "proven", count: 1 },
        { stage: "identity", reason: "identity_missing", evidence: "missing", count: 1 },
      ])
    ).toBe("Katalog: 0 · identity_missing=1");

    const overflowDetail = formatSearchDecisionDetail([
      { stage: "catalogue", reason: "catalogue_candidates", evidence: "proven", count: 25 },
      { stage: "identity", reason: "identity_verified", evidence: "proven", count: 3 },
      { stage: "language", reason: "language_unknown", evidence: "missing", count: 6 },
      { stage: "rendition", reason: "rendition_unverified", evidence: "missing", count: 4 },
      { stage: "rendition", reason: "rendition_unverified", evidence: "conflicting", count: 2 },
      { stage: "availability", reason: "rights_expired", evidence: "unavailable", count: 2 },
      { stage: "identity", reason: "alias_conflict", evidence: "conflicting", count: 5 },
      { stage: "identity", reason: "coordinate_conflict", evidence: "conflicting", count: 1 },
      { stage: "identity", reason: "year_conflict", evidence: "conflicting", count: 1 },
      { stage: "runtime", reason: "runtime_outside_tolerance", evidence: "conflicting", count: 3 },
      { stage: "runtime", reason: "minimum_duration", evidence: "conflicting", count: 2 },
      { stage: "catalogue", reason: "source_failed", evidence: "unavailable", count: 1 },
      { stage: "catalogue", reason: "window_limited", evidence: "missing", count: 1 },
      { stage: "request", reason: "budget_exhausted", evidence: "unavailable", count: 1 },
      { stage: "language", reason: "language_verified", evidence: "proven", count: 9 },
      { stage: "rendition", reason: "rendition_verified", evidence: "proven", count: 3 },
    ]);
    expect(overflowDetail).toBeDefined();
    expect(overflowDetail!.length).toBeLessThanOrEqual(240);
    expect(overflowDetail).toContain("Katalog: 25");
    expect(overflowDetail).toContain("identity_verified=3");
    expect(overflowDetail).toContain("language_unknown=6");
    expect(overflowDetail).toContain("rendition_unverified=6");
    expect(overflowDetail).toContain("rights_expired=2");
    expect(overflowDetail).toMatch(/ · \+\d+$/);
  });

  it("records decision detail and capped releaseSample in the ring buffer and emits them over SSE without leaking apikey or validation items", async () => {
    const secret = "newznab-activity-secret-8844";
    process.env.PINGUFUNK_API_KEY = secret;
    const sseEvents: LiveActivityEvent[] = [];
    const unsubscribe = subscribeLiveEvents((event) => {
      if (event.type === "activity.recorded") sseEvents.push(event.event);
    });
    expect(unsubscribe).not.toBeNull();

    try {
      const releases = [1, 2, 3, 4].flatMap((num) => {
        const source: ApiResultItem = {
          channel: "ARD",
          topic: "Beispielserie",
          title: `Staffel 1 (${num}/4)`,
          description: `Synthetic episode ${num}`,
          filmlisteTimestamp: 1_700_000_000 + num * 60,
          duration: 2700,
          size: 800_000_000,
          audioLanguage: "deu",
          sourceVideoDimensions: [
            { url: `https://example.invalid/ep-${num}.mp4?quality=720p`, width: 1280, height: 720 },
          ],
          url_website: `https://example.invalid/ep-${num}`,
          url_video: `https://example.invalid/ep-${num}.mp4?quality=720p`,
          url_video_low: "",
          url_video_hd: "",
        };
        return generateGenericRssItems(source, "720p", "tv");
      });

      showMocks.getShowInfoByTvdbId.mockResolvedValue({
        id: 55123,
        name: "Beispielserie",
        germanName: "Beispielserie",
        aliases: [],
        episodes: [],
      });
      mediathekMocks.fetchSearchResultsById.mockImplementation(async () => {
        recordDecision("catalogue", "catalogue_candidates", "proven", 14);
        recordDecision("identity", "identity_verified", "proven", 4);
        recordDecision("language", "language_unknown", "missing", 3);
        recordDecision("rendition", "rendition_unverified", "missing", 2);
        recordDecision("availability", "rights_expired", "unavailable", 1);
        return convertItemsToRss(releases, 100, 0);
      });

      const response = await GET(
        new NextRequest(
          `http://localhost/api/newznab?t=tvsearch&tvdbid=55123&season=1&apikey=${secret}`
        )
      );
      expect(response.status).toBe(200);
      const xml = await response.text();
      expect(xml).toContain(`apikey=${secret}`);

      const ringEvents = listActivities({ filter: "search" });
      expect(ringEvents).toHaveLength(1);
      const recorded = ringEvents[0];
      expect(recorded.resultCount).toBe(4);
      expect(recorded.detail).toBe(
        "Katalog: 14 · identity_verified=4 · language_unknown=3 · rendition_unverified=2 · rights_expired=1"
      );
      expect(recorded.releaseSample).toEqual(releases.slice(0, 3).map((item) => item.title));
      expect(recorded.releaseSample).not.toContain("Pingufunk");
      expect(recorded.releaseSample).not.toContain(releases[3].title);

      expect(sseEvents).toHaveLength(1);
      expect(sseEvents[0]).toMatchObject({
        id: recorded.id,
        detail: recorded.detail,
        releaseSample: recorded.releaseSample,
      });

      const serialized = JSON.stringify({ ring: ringEvents, sse: sseEvents });
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain("example.invalid");

      // Empty RSS sync returns synthetic validation XML to caller, but never logs validation release in releaseSample.
      mediathekMocks.fetchSearchResultsForRssSync.mockImplementation(async () => {
        recordDecision("catalogue", "catalogue_empty", "proven", 1);
        return EMPTY_RSS;
      });
      const validationResp = await GET(
        new NextRequest(
          `http://localhost/api/newznab?t=search&cat=5000&limit=100&offset=0&apikey=${secret}`
        )
      );
      expect(validationResp.status).toBe(200);
      expect(await validationResp.text()).toContain("Pingufunk.Validation");

      const latest = listActivities({ filter: "search" })[0];
      expect(latest.type).toBe("rss");
      expect(latest.resultCount).toBe(0);
      expect(latest.detail).toBe("Katalog: 0");
      expect(latest.releaseSample).toBeUndefined();

      // Failing search records decision detail including request_failed.
      mediathekMocks.fetchSearchResultsByString.mockRejectedValue(
        new Error(`upstream failure apikey=${secret}`)
      );
      const failedResp = await GET(
        new NextRequest(`http://localhost/api/newznab?t=search&q=Broken&apikey=${secret}`)
      );
      expect(failedResp.status).toBe(503);
      const failedEvent = listActivities({ filter: "search" })[0];
      expect(failedEvent.outcome).toBe("error");
      expect(failedEvent.detail).toContain("request_failed=1");
      expect(JSON.stringify(failedEvent)).not.toContain(secret);
    } finally {
      unsubscribe?.();
      delete process.env.PINGUFUNK_API_KEY;
    }
  });
});
