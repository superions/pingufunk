import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const {
  findManyRulesetsMock,
  findManyArrEpisodesMock,
  catalogueSearchMock,
  ensureRulesetsLoadedMock,
  getBundledRulesetsMock,
} = vi.hoisted(() => ({
  findManyRulesetsMock: vi.fn(),
  findManyArrEpisodesMock: vi.fn(),
  catalogueSearchMock: vi.fn(),
  ensureRulesetsLoadedMock: vi.fn(async () => undefined),
  getBundledRulesetsMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    generatedRuleset: {
      findMany: findManyRulesetsMock,
    },
    arrEpisode: {
      findMany: findManyArrEpisodesMock,
    },
  },
}));

vi.mock("@/catalogue/store", () => ({
  getCatalogueStore: () => ({
    search: catalogueSearchMock,
  }),
}));

vi.mock("@/matching/rulesets", async () => {
  const actual = await vi.importActual<typeof import("@/matching/rulesets")>("@/matching/rulesets");
  return {
    ...actual,
    ensureRulesetsLoaded: ensureRulesetsLoadedMock,
    getBundledRulesets: getBundledRulesetsMock,
    loadGeneratedRulesets: vi.fn(async () => undefined),
  };
});

import { GET as getRulesets } from "./route";
import { POST as postRulesetTest } from "./test/route";

describe("/api/rulesets & /api/rulesets/test P4 contracts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findManyRulesetsMock.mockResolvedValue([
      {
        id: "custom-1",
        topic: "Tatort",
        tvdbId: 83214,
        showName: "Tatort",
        germanName: null,
        matchingStrategy: "ItemTitleExact",
        filters: "[]",
        episodeRegex: "",
        seasonRegex: "",
        titleRegexRules: "[]",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);
    getBundledRulesetsMock.mockReturnValue([
      {
        id: 7,
        mediaId: 1,
        topic: "Wilsberg",
        priority: 1,
        filters: "[]",
        titleRegexRules: "[]",
        episodeRegex: null,
        seasonRegex: null,
        matchingStrategy: "ItemTitleExact",
        media: {
          media_id: 1,
          media_name: "Wilsberg",
          media_type: "show",
          media_tvdbId: 79480,
          media_tmdbId: null,
          media_imdbId: null,
        },
      },
    ]);
  });

  it("preserves legacy array response on bare GET /api/rulesets and returns { custom, bundled } with ?includeBundled=1", async () => {
    const bareRes = await getRulesets(new NextRequest("http://localhost:3000/api/rulesets"));
    expect(bareRes.status).toBe(200);
    const bareBody = await bareRes.json();
    expect(Array.isArray(bareBody)).toBe(true);
    expect(bareBody).toHaveLength(1);
    expect(ensureRulesetsLoadedMock).not.toHaveBeenCalled();

    const bundledRes = await getRulesets(
      new NextRequest("http://localhost:3000/api/rulesets?includeBundled=1")
    );
    expect(bundledRes.status).toBe(200);
    const bundledBody = await bundledRes.json();
    expect(ensureRulesetsLoadedMock).toHaveBeenCalledTimes(1);
    expect(bundledBody.custom).toHaveLength(1);
    expect(bundledBody.bundled).toEqual([
      expect.objectContaining({
        topic: "Wilsberg",
        tvdbId: 79480,
        showName: "Wilsberg",
        matchingStrategy: "ItemTitleExact",
      }),
    ]);
  });

  it("suggests strategy and regex patterns via mode=suggest and resolves local ArrEpisode labels during dry-run", async () => {
    catalogueSearchMock.mockResolvedValue([
      {
        id: "c1",
        channel: "ARD",
        topic: "Mord mit Aussicht",
        title: "Staffel 1 Folge 1: Ausgerechnet Hengasch (S01/E01)",
        description: "",
        broadcastAt: 1_760_000_000,
        durationSeconds: 2900,
        sizeBytes: 900_000_000,
        urlVideo: "https://example.org/1.mp4",
        urlVideoHd: null,
        urlVideoLow: null,
        urlSubtitle: null,
        urlWebsite: "https://example.org/1",
      },
      {
        id: "c2",
        channel: "ARD",
        topic: "Mord mit Aussicht",
        title: "Staffel 1 Folge 2: Waldeslust (S01/E02)",
        description: "",
        broadcastAt: 1_760_086_400,
        durationSeconds: 2900,
        sizeBytes: 900_000_000,
        urlVideo: "https://example.org/2.mp4",
        urlVideoHd: null,
        urlVideoLow: null,
        urlSubtitle: null,
        urlWebsite: "https://example.org/2",
      },
      {
        id: "c3",
        channel: "ARD",
        topic: "Mord mit Aussicht",
        title: "Staffel 1 Folge 3: Fingerübung (S01/E03)",
        description: "",
        broadcastAt: 1_760_172_800,
        durationSeconds: 2900,
        sizeBytes: 900_000_000,
        urlVideo: "https://example.org/3.mp4",
        urlVideoHd: null,
        urlVideoLow: null,
        urlSubtitle: null,
        urlWebsite: "https://example.org/3",
      },
    ]);

    const suggestRes = await postRulesetTest(
      new NextRequest("http://localhost:3000/api/rulesets/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "suggest", topic: "Mord mit Aussicht" }),
      })
    );
    expect(suggestRes.status).toBe(200);
    const suggestion = await suggestRes.json();
    expect(suggestion.matchingStrategy).toBe("SeasonAndEpisodeNumber");
    expect(suggestion.sampleCount).toBe(3);
    expect(suggestion.seasonRegex).toBeTruthy();
    expect(suggestion.episodeRegex).toBeTruthy();

    findManyArrEpisodesMock.mockResolvedValue([
      {
        seasonNumber: 1,
        episodeNumber: 1,
        title: "Ausgerechnet Hengasch",
        airDate: "2008-01-07",
      },
    ]);

    const dryRunRes = await postRulesetTest(
      new NextRequest("http://localhost:3000/api/rulesets/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topic: "Mord mit Aussicht",
          tvdbId: 84001,
          matchingStrategy: suggestion.matchingStrategy,
          seasonRegex: suggestion.seasonRegex,
          episodeRegex: suggestion.episodeRegex,
          filters: [],
          titleRegexRules: [],
        }),
      })
    );
    expect(dryRunRes.status).toBe(200);
    const dryRun = await dryRunRes.json();
    expect(dryRun.matchedCount).toBe(3);
    expect(dryRun.candidates[0].resolvedEpisode).toBe("S01E01 – Ausgerechnet Hengasch");
    expect(findManyArrEpisodesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { seriesTvdbId: 84001 },
        orderBy: [{ seasonNumber: "desc" }, { episodeNumber: "desc" }],
      })
    );
  });

  it("fails closed on ambiguous ItemTitleIncludes substring matches during dry-run", async () => {
    catalogueSearchMock.mockResolvedValue([
      {
        id: "c-amb",
        channel: "ARD",
        topic: "Kurz",
        title: "Folge: Die",
        description: "",
        broadcastAt: 1_760_000_000,
        durationSeconds: 1800,
        sizeBytes: 500_000_000,
        urlVideo: "https://example.org/amb.mp4",
        urlVideoHd: null,
        urlVideoLow: null,
        urlSubtitle: null,
        urlWebsite: "https://example.org/amb",
      },
    ]);
    findManyArrEpisodesMock.mockResolvedValue([
      { seasonNumber: 1, episodeNumber: 1, title: "Die erste Folge", airDate: "2024-01-01" },
      { seasonNumber: 1, episodeNumber: 2, title: "Die zweite Folge", airDate: "2024-01-08" },
    ]);

    const res = await postRulesetTest(
      new NextRequest("http://localhost:3000/api/rulesets/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topic: "Kurz",
          tvdbId: 12345,
          matchingStrategy: "ItemTitleIncludes",
          filters: [],
          titleRegexRules: [{ type: "regex", field: "title", pattern: "Folge:\\s*(.+)" }],
        }),
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.candidates[0].resolvedEpisode).toBeUndefined();
  });
});
