import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { CatalogueEntry } from "@/catalogue/types";
import { MatchingStrategy, type Ruleset, type TvdbData } from "@/types";

const {
  findManyMock,
  createMock,
  updateMock,
  deleteMock,
  catalogueSearchMock,
  resolveSeriesMock,
  loadReadOnlySeriesMock,
  ensureRulesetsLoadedMock,
  getBundledRulesetsMock,
  loadGeneratedRulesetsMock,
} = vi.hoisted(() => ({
  findManyMock: vi.fn(),
  createMock: vi.fn(),
  updateMock: vi.fn(),
  deleteMock: vi.fn(),
  catalogueSearchMock: vi.fn(),
  resolveSeriesMock: vi.fn(),
  loadReadOnlySeriesMock: vi.fn(),
  ensureRulesetsLoadedMock: vi.fn(async () => {}),
  getBundledRulesetsMock: vi.fn((): Ruleset[] => []),
  loadGeneratedRulesetsMock: vi.fn(async () => {}),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    generatedRuleset: {
      findMany: findManyMock,
      create: createMock,
      update: updateMock,
      delete: deleteMock,
    },
  },
}));

vi.mock("@/lib/cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cache")>();
  return {
    ...actual,
    clearMetadataCaches: vi.fn(),
  };
});

vi.mock("@/lib/settings", () => ({
  getMinDurationSeconds: vi.fn(async () => 300),
  getSetting: vi.fn(async (key: string) => {
    if (key === "matching.strategy") return "fuzzy";
    if (key === "matching.threshold") return "0.7";
    if (key === "matching.sonarr.tolerancePercent") return "20";
    return null;
  }),
}));

vi.mock("@/catalogue/store", () => ({
  getCatalogueStore: () => ({
    search: catalogueSearchMock,
  }),
}));

vi.mock("@/metadata", () => ({
  resolveSeries: resolveSeriesMock,
}));

vi.mock("@/matching/explain-series", () => ({
  loadReadOnlySeries: loadReadOnlySeriesMock,
}));

vi.mock("@/matching/rulesets", () => ({
  ensureRulesetsLoaded: ensureRulesetsLoadedMock,
  getBundledRulesets: getBundledRulesetsMock,
  loadGeneratedRulesets: loadGeneratedRulesetsMock,
}));

import { DELETE as deleteRuleset, GET as getRulesets, POST as postRuleset } from "./route";
import { POST as testRuleset } from "./test/route";
import { POST as suggestRuleset } from "./suggest/route";

function makeCatalogueEntry(overrides: Partial<CatalogueEntry> = {}): CatalogueEntry {
  return {
    id: "entry-1",
    channel: "ARD",
    topic: "Feuer & Flamme",
    title: "Feuer & Flamme (S08/E01)",
    description: "Folge 1",
    broadcastAt: 1_700_000_000,
    duration: 2700,
    size: 800_000_000,
    urlWebsite: "https://www.ardmediathek.de/video/1",
    urlSubtitle: "",
    geo: "DE-AT-CH",
    urlVideo: "https://cdn.ard.de/video.mp4",
    urlVideoLow: "",
    urlVideoHd: "https://cdn.ard.de/video-hd.mp4",
    isNew: false,
    catalogueUpdatedAt: 1_700_000_000,
    ...overrides,
  };
}

describe("/api/rulesets, /api/rulesets/test, and /api/rulesets/suggest (R3.1b)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    findManyMock.mockResolvedValue([]);
    catalogueSearchMock.mockResolvedValue([]);
    resolveSeriesMock.mockResolvedValue(null);
    loadReadOnlySeriesMock.mockResolvedValue({
      source: "missing",
      show: null,
      aliases: [],
      averageRuntimeMinutes: null,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns user and read-only bundled rulesets when includeBundled=1 and blocks mutating bundled IDs", async () => {
    findManyMock.mockResolvedValueOnce([
      {
        id: "user-rule-1",
        topic: "Tatort",
        tvdbId: 83214,
        showName: "Tatort",
        germanName: "Tatort",
        priority: 0,
        matchingStrategy: "SeasonAndEpisodeNumber",
        filters: "[]",
        episodeRegex: "E(\\d+)",
        seasonRegex: "S(\\d+)",
        seasonOffset: 0,
        episodeOffset: 0,
        staticSeason: null,
        seasonMapJson: "{}",
        extractField: "title",
        titleRegexRules: "[]",
        createdAt: new Date("2026-12-30T00:00:00Z"),
        updatedAt: new Date("2026-12-30T00:00:00Z"),
      },
    ]);
    getBundledRulesetsMock.mockReturnValueOnce([
      {
        id: 140,
        mediaId: 76107,
        topic: "Doctor Who",
        priority: 0,
        filters: '[{"attribute":"duration","type":"LessThan","value":"30"}]',
        titleRegexRules: "[]",
        episodeRegex: "E(\\d+)",
        seasonRegex: "S(\\d+)",
        matchingStrategy: MatchingStrategy.SeasonAndEpisodeNumber,
        media: {
          media_id: 140,
          media_name: "Doctor Who",
          media_type: "show",
          media_tvdbId: 76107,
          media_tmdbId: null,
          media_imdbId: null,
        },
      },
    ]);

    const res = await getRulesets(
      new NextRequest("http://localhost/api/rulesets?includeBundled=1")
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(2);
    expect(body[0]).toMatchObject({ id: "user-rule-1", source: "user", readOnly: false });
    expect(body[1]).toMatchObject({
      id: "bundled:140",
      tvdbId: 76107,
      source: "bundled",
      readOnly: true,
    });

    // Mutating or deleting a bundled ID is rejected with 403
    const postBundled = await postRuleset(
      new NextRequest("http://localhost/api/rulesets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "bundled:140",
          topic: "Doctor Who",
          tvdbId: 76107,
          showName: "Doctor Who",
          matchingStrategy: "SeasonAndEpisodeNumber",
        }),
      })
    );
    expect(postBundled.status).toBe(403);

    const deleteBundled = await deleteRuleset(
      new NextRequest("http://localhost/api/rulesets?id=bundled:140", { method: "DELETE" })
    );
    expect(deleteBundled.status).toBe(403);
    expect(updateMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it("resolves target episodes and enforces the Stage-3 runtime guard in POST /api/rulesets/test when tvdbId is set", async () => {
    const show: TvdbData = {
      id: 329324,
      name: "Feuer & Flamme",
      germanName: "Feuer & Flamme",
      aliases: [],
      episodes: [
        {
          seasonNumber: 8,
          episodeNumber: 1,
          name: "Großbrand",
          aired: new Date("2024-03-01T00:00:00Z"),
          runtime: 45,
        },
        {
          seasonNumber: 8,
          episodeNumber: 2,
          name: "Einsatz am Hafen",
          aired: new Date("2024-03-08T00:00:00Z"),
          runtime: 45,
        },
      ],
    };
    resolveSeriesMock.mockResolvedValueOnce(show);
    catalogueSearchMock.mockResolvedValueOnce([
      makeCatalogueEntry({
        id: "ep1-ok",
        title: "Feuer & Flamme (S2024/E01)",
        duration: 2700, // 45m -> accepted
      }),
      makeCatalogueEntry({
        id: "ep2-too-long",
        title: "Feuer & Flamme (S2024/E02)",
        duration: 5400, // 90m film -> rejected by Stage-3 runtime guard against 45m episode
      }),
    ]);

    const res = await testRuleset(
      new NextRequest("http://localhost/api/rulesets/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topic: "Feuer & Flamme",
          tvdbId: 329324,
          matchingStrategy: "SeasonAndEpisodeNumber",
          seasonRegex: "\\(S(\\d{4})/E\\d+\\)",
          episodeRegex: "\\(S\\d{4}/E(\\d+)\\)",
          seasonMap: { "2024": 8 },
        }),
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.seriesResolved).toBe(true);
    expect(data.matchedCount).toBe(1);
    expect(data.rejectedCount).toBe(1);
    expect(data.candidates[0]).toMatchObject({
      matched: true,
      season: 8,
      episode: 1,
      runtimeRejected: false,
      resolvedEpisode: { seasonNumber: 8, episodeNumber: 1, name: "Großbrand" },
    });
    expect(data.candidates[1]).toMatchObject({
      matched: false,
      runtimeRejected: true,
      expectedRuntimeMinutes: 45,
      resolvedEpisode: { seasonNumber: 8, episodeNumber: 2, name: "Einsatz am Hafen" },
    });
  });

  it("suggests a tested ruleset draft via POST /api/rulesets/suggest with 0 DB writes even under PINGUFUNK_WRITES_ENABLED=0", async () => {
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    const show: TvdbData = {
      id: 329324,
      name: "Feuer & Flamme",
      germanName: "Feuer & Flamme",
      aliases: [],
      episodes: [
        { seasonNumber: 8, episodeNumber: 1, name: "Folge 1", aired: null, runtime: 44 },
        { seasonNumber: 8, episodeNumber: 2, name: "Folge 2", aired: null, runtime: 44 },
        { seasonNumber: 8, episodeNumber: 3, name: "Folge 3", aired: null, runtime: 44 },
      ],
    };
    loadReadOnlySeriesMock.mockResolvedValueOnce({
      source: "arr_inventory",
      show,
      aliases: [],
      averageRuntimeMinutes: 44,
    });
    catalogueSearchMock.mockResolvedValueOnce([
      makeCatalogueEntry({ id: "c1", title: "Feuer & Flamme (S08/E01)", duration: 2640 }),
      makeCatalogueEntry({ id: "c2", title: "Feuer & Flamme (S08/E02)", duration: 2640 }),
      makeCatalogueEntry({ id: "c3", title: "Feuer & Flamme (S08/E03)", duration: 2640 }),
    ]);

    const res = await suggestRuleset(
      new NextRequest("http://localhost/api/rulesets/suggest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tvdbId: 329324, topic: "Feuer & Flamme" }),
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.found).toBe(true);
    expect(data.suggestion).toMatchObject({
      topic: "Feuer & Flamme",
      tvdbId: 329324,
      matchingStrategy: "SeasonAndEpisodeNumber",
      extractField: "title",
      filters: [{ attribute: "duration", type: "GreaterThan", value: "22" }],
    });
    expect(data.preview).toMatchObject({
      seriesResolved: true,
      totalEvaluated: 3,
      matchedCount: 3,
      rejectedCount: 0,
    });
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });
});
