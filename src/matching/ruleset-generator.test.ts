import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PingufunkError } from "@/lib/errors";
import { MatchingStrategy, type ApiResultItem, type TvdbData } from "@/types";

const { findFirstMock, findUniqueMock, createMock, findManyMock } = vi.hoisted(() => ({
  findFirstMock: vi.fn(),
  findUniqueMock: vi.fn(),
  createMock: vi.fn(),
  findManyMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    generatedRuleset: {
      findFirst: findFirstMock,
      findUnique: findUniqueMock,
      create: createMock,
      findMany: findManyMock,
    },
  },
}));

import {
  generateRulesetForShow,
  getGeneratedRulesetByTvdbId,
  getGeneratedRulesets,
} from "./ruleset-generator";

function makeShow(overrides: Partial<TvdbData> = {}): TvdbData {
  return {
    id: 83214,
    name: "Crime Scene",
    germanName: "Tatort",
    aliases: [],
    episodes: [
      {
        seasonNumber: 2026,
        episodeNumber: 1,
        name: "Folge 1",
        aired: new Date("2026-01-04"),
        runtime: 90,
      },
    ],
    ...overrides,
  };
}

function makeDbRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "rule-1",
    topic: "Tatort",
    tvdbId: 83214,
    showName: "Crime Scene",
    germanName: "Tatort",
    matchingStrategy: MatchingStrategy.SeasonAndEpisodeNumber,
    filters: '[{"attribute":"duration","type":"GreaterThan","value":"15"}]',
    episodeRegex: "E(\\d+)",
    seasonRegex: "S(\\d+)",
    titleRegexRules: "[]",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

function makeMediathekItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "ARD",
    topic: "Crime Scene",
    title: "Crime Scene - S01E01",
    description: "Episode 1",
    filmlisteTimestamp: 1735948800,
    duration: 5400,
    size: 1_200_000_000,
    url_video: "https://cdn.ard.de/video.mp4",
    url_video_hd: "https://cdn.ard.de/video-hd.mp4",
    url_video_low: "",
    url_website: "https://www.ardmediathek.de/video/1",
    url_subtitle: "",
    ...overrides,
  };
}

describe("ruleset-generator", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    findFirstMock.mockResolvedValue(null);
    findUniqueMock.mockResolvedValue(null);
    findManyMock.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects invalid or mismatched TVDB IDs and honors read-only maintenance mode", async () => {
    const searchFn = vi.fn();
    expect(await generateRulesetForShow(0, makeShow({ id: 0 }), undefined, searchFn)).toBeNull();
    expect(
      await generateRulesetForShow(999, makeShow({ id: 83214 }), undefined, searchFn)
    ).toBeNull();
    expect(findFirstMock).not.toHaveBeenCalled();

    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    expect(await generateRulesetForShow(83214, makeShow(), undefined, searchFn)).toBeNull();
    expect(searchFn).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it("returns existing DB ruleset without searching and lists/fetches stored rulesets", async () => {
    const dbRow = makeDbRow();
    findFirstMock.mockResolvedValueOnce(dbRow).mockResolvedValueOnce(dbRow);
    findManyMock.mockResolvedValueOnce([dbRow]);
    const searchFn = vi.fn();

    const existing = await generateRulesetForShow(83214, makeShow(), undefined, searchFn);
    expect(existing?.topic).toBe("Tatort");
    expect(searchFn).not.toHaveBeenCalled();

    expect((await getGeneratedRulesets())[0]?.topic).toBe("Tatort");
    expect((await getGeneratedRulesetByTvdbId(83214))?.media.media_tvdbId).toBe(83214);
  });

  it("persists a newly analyzed ruleset via prisma.generatedRuleset.create with expected payload", async () => {
    const show = makeShow();
    const searchFn = vi
      .fn()
      .mockResolvedValueOnce([
        makeMediathekItem({ topic: "Tatort", title: "Tatort (S01/E01)", duration: 5400 }),
        makeMediathekItem({ topic: "Tatort", title: "Tatort (S01/E02)", duration: 5400 }),
        makeMediathekItem({ topic: "Tatort", title: "Tatort (S01/E03)", duration: 5400 }),
      ]);
    const createdRow = makeDbRow({
      topic: "Tatort",
      tvdbId: 83214,
      matchingStrategy: MatchingStrategy.SeasonAndEpisodeNumber,
    });
    createMock.mockResolvedValueOnce(createdRow);

    const generated = await generateRulesetForShow(83214, show, undefined, searchFn);
    expect(generated?.topic).toBe("Tatort");
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock).toHaveBeenCalledWith({
      data: expect.objectContaining({
        topic: "Tatort",
        tvdbId: 83214,
        showName: "Crime Scene",
        germanName: "Tatort",
        matchingStrategy: MatchingStrategy.SeasonAndEpisodeNumber,
        filters: expect.stringContaining('"GreaterThan"'),
        episodeRegex: expect.stringMatching(/\S+/),
        seasonRegex: expect.stringMatching(/\S+/),
        titleRegexRules: "[]",
      }),
    });
  });

  it("falls back to English show name, resolves concurrent P2002 races, and throws 503 when search provider returns null", async () => {
    const show = makeShow();
    const searchFn = vi
      .fn()
      .mockResolvedValueOnce([]) // German name "Tatort" yields 0
      .mockResolvedValueOnce([
        makeMediathekItem({ topic: "Crime Scene", title: "Crime Scene (S01/E01)" }),
        makeMediathekItem({ topic: "Crime Scene", title: "Crime Scene (S01/E02)" }),
      ]);

    const winnerRow = makeDbRow({ topic: "Crime Scene" });
    createMock.mockRejectedValueOnce(Object.assign(new Error("Unique"), { code: "P2002" }));
    findUniqueMock
      .mockResolvedValueOnce(null) // initial lookup before create
      .mockResolvedValueOnce(winnerRow); // race winner lookup after P2002

    const generated = await generateRulesetForShow(83214, show, undefined, searchFn);
    expect(searchFn).toHaveBeenCalledTimes(2);
    expect(generated?.topic).toBe("Crime Scene");
    expect(generated?.media.media_tvdbId).toBe(83214);

    // Search outage (null) throws retryable 503 PingufunkError
    const failingSearch = vi.fn().mockResolvedValueOnce(null);
    await expect(
      generateRulesetForShow(83214, show, undefined, failingSearch)
    ).rejects.toMatchObject({
      name: "PingufunkError",
      code: "RULESET_SEARCH_UNAVAILABLE",
      httpStatus: 503,
      retryable: true,
    } satisfies Partial<PingufunkError>);
  });

  it("derives proportional minimum duration filter for short-form series instead of hardcoded 15 minutes", async () => {
    const shortShow = makeShow({
      id: 77777,
      name: "Kurzserie",
      germanName: "Kurzserie",
      episodes: [
        { seasonNumber: 1, episodeNumber: 1, name: "Teil 1", aired: null, runtime: 6 },
        { seasonNumber: 1, episodeNumber: 2, name: "Teil 2", aired: null, runtime: 6 },
      ],
    });
    const searchFn = vi
      .fn()
      .mockResolvedValueOnce([
        makeMediathekItem({ topic: "Kurzserie", title: "Kurzserie (S01/E01)", duration: 360 }),
        makeMediathekItem({ topic: "Kurzserie", title: "Kurzserie (S01/E02)", duration: 360 }),
      ]);
    createMock.mockResolvedValueOnce(
      makeDbRow({
        tvdbId: 77777,
        topic: "Kurzserie",
        filters: '[{"attribute":"duration","type":"GreaterThan","value":"3"}]',
      })
    );

    await generateRulesetForShow(77777, shortShow, undefined, searchFn);
    expect(createMock).toHaveBeenCalledWith({
      data: expect.objectContaining({
        filters: '[{"attribute":"duration","type":"GreaterThan","value":"3"}]',
      }),
    });

    // A short Season-0 teaser must NEVER collapse the duration filter of a regular 45-min series
    const regularWithTeaser = makeShow({
      id: 77778,
      name: "Krimi",
      germanName: "Krimi",
      episodes: [
        { seasonNumber: 0, episodeNumber: 1, name: "Teaser", aired: null, runtime: 2 },
        { seasonNumber: 1, episodeNumber: 1, name: "Folge 1", aired: null, runtime: 45 },
        { seasonNumber: 1, episodeNumber: 2, name: "Folge 2", aired: null, runtime: 45 },
      ],
    });
    const krimiSearch = vi
      .fn()
      .mockResolvedValueOnce([
        makeMediathekItem({ topic: "Krimi", title: "Krimi (S01/E01)", duration: 2700 }),
        makeMediathekItem({ topic: "Krimi", title: "Krimi (S01/E02)", duration: 2700 }),
      ]);
    createMock.mockResolvedValueOnce(
      makeDbRow({
        tvdbId: 77778,
        topic: "Krimi",
        filters: '[{"attribute":"duration","type":"GreaterThan","value":"15"}]',
      })
    );
    await generateRulesetForShow(77778, regularWithTeaser, undefined, krimiSearch);
    expect(createMock).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        filters: '[{"attribute":"duration","type":"GreaterThan","value":"15"}]',
      }),
    });
  });
});
