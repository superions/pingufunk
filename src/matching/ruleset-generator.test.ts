import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PingufunkError } from "@/lib/errors";
import { MatchingStrategy, type ApiResultItem, type TvdbData } from "@/types";

const { findFirstMock, createMock, findManyMock, writeTransactionMock } = vi.hoisted(() => ({
  findFirstMock: vi.fn(),
  createMock: vi.fn(),
  findManyMock: vi.fn(),
  writeTransactionMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    generatedRuleset: {
      findFirst: findFirstMock,
      create: createMock,
      findMany: findManyMock,
    },
  },
  writeTransaction: writeTransactionMock,
}));

import {
  generateRulesetForShow,
  getGeneratedRulesetByTvdbId,
  getGeneratedRulesets,
} from "./ruleset-generator";
import { rulesetSaveSchema } from "./ruleset-eval";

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
    findManyMock.mockResolvedValue([]);
    writeTransactionMock.mockImplementation(
      async (
        callback: (tx: {
          generatedRuleset: { findFirst: typeof findFirstMock; create: typeof createMock };
        }) => Promise<unknown>
      ) =>
        callback({
          generatedRuleset: {
            findFirst: findFirstMock,
            create: createMock,
          },
        })
    );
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
    const createdPayload = createMock.mock.calls[0][0].data;
    expect(createdPayload).toMatchObject({
      topic: "Tatort",
      tvdbId: 83214,
      showName: "Crime Scene",
      germanName: "Tatort",
      matchingStrategy: MatchingStrategy.SeasonAndEpisodeNumber,
      // R3.1a: 90-min show derives 50% median -> 45 min instead of hardcoded 15 min
      filters: JSON.stringify([{ attribute: "duration", type: "GreaterThan", value: "45" }]),
      episodeRegex: expect.stringMatching(/\S+/),
      seasonRegex: expect.stringMatching(/\S+/),
      titleRegexRules: "[]",
    });
    expect(() => rulesetSaveSchema.parse(createdPayload)).not.toThrow();

    // Short 10-minute series derives 5 min threshold (not hardcoded 15 min) and ItemTitleIncludes output passes strict schema
    const shortShow = makeShow({
      id: 99100,
      name: "Short Show",
      germanName: "Kurzserie",
      episodes: [
        { seasonNumber: 1, episodeNumber: 1, name: "Hallo", aired: null, runtime: 10 },
        { seasonNumber: 1, episodeNumber: 2, name: "Welt", aired: null, runtime: 10 },
      ],
    });
    const shortSearch = vi
      .fn()
      .mockResolvedValueOnce([
        makeMediathekItem({ topic: "Kurzserie", title: "Kurzserie: Hallo", duration: 600 }),
        makeMediathekItem({ topic: "Kurzserie", title: "Kurzserie: Welt", duration: 600 }),
      ]);
    createMock.mockResolvedValueOnce(
      makeDbRow({
        topic: "Kurzserie",
        tvdbId: 99100,
        matchingStrategy: MatchingStrategy.ItemTitleIncludes,
      })
    );
    await generateRulesetForShow(99100, shortShow, undefined, shortSearch);
    const shortPayload = createMock.mock.calls[1][0].data;
    expect(shortPayload.filters).toBe(
      JSON.stringify([{ attribute: "duration", type: "GreaterThan", value: "5" }])
    );
    expect(() => rulesetSaveSchema.parse(shortPayload)).not.toThrow();
  });

  it("falls back to English show name, avoids duplicate inserts via transaction guard, and throws 503 when search provider returns null", async () => {
    const show = makeShow();
    const searchFn = vi
      .fn()
      .mockResolvedValueOnce([]) // German name "Tatort" yields 0
      .mockResolvedValueOnce([
        makeMediathekItem({ topic: "Crime Scene", title: "Crime Scene (S01/E01)" }),
        makeMediathekItem({ topic: "Crime Scene", title: "Crime Scene (S01/E02)" }),
      ]);

    const winnerRow = makeDbRow({ id: "winner-tx-rule", topic: "Crime Scene", priority: 0 });
    findFirstMock
      .mockResolvedValueOnce(null) // initial lookup by tvdbId
      .mockResolvedValueOnce(null) // pre-tx lookup by (tvdbId, topic)
      .mockResolvedValueOnce(winnerRow); // race winner observed inside writeTransaction

    const generated = await generateRulesetForShow(83214, show, undefined, searchFn);
    expect(searchFn).toHaveBeenCalledTimes(2);
    expect(createMock).not.toHaveBeenCalled();
    expect(generated?.topic).toBe("Crime Scene");
    expect(generated?.dbId).toBe("winner-tx-rule");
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
});
