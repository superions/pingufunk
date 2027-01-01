import path from "node:path";
import { promises as fs } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "@/lib/logger";
import { formatBerlinCalendarDate, parseGermanDate } from "@/lib/german-date";
import {
  evaluateRulesetDraftAgainstItem,
  extractValueUsingRegex,
  filterMatches,
  rulesetSaveSchema,
  rulesetTestSchema,
} from "./ruleset-eval";
import { matchRulesetEpisodeByTitle } from "./title-normalize";
import {
  findEpisodeByAirDate,
  MatchingStrategy,
  MatchType,
  type ApiResultItem,
  type Filter,
  type Ruleset,
  type TvdbData,
} from "@/types";

vi.mock("@/matching/ruleset-generator", () => ({
  getGeneratedRulesets: vi.fn(async () => []),
  generateRulesetForShow: vi.fn(async () => null),
  getGeneratedRulesetByTvdbId: vi.fn(async () => null),
}));

import {
  clearRulesetsMemoryCache,
  ensureRulesetsLoaded,
  getAllTopics,
  getRulesetsForTopic,
  getRulesetsForTopicAndTvdbId,
  resolveRulesetTvdbId,
} from "./rulesets";

describe("Rulesets loading and hourly refresh hygiene (P2.4)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));
    clearRulesetsMemoryCache();
    delete process.env.RULESETS_URL;
  });

  afterEach(() => {
    clearRulesetsMemoryCache();
    delete process.env.RULESETS_URL;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("loads bundled data/rulesets.json once without logging fallback spam or re-reading after >1h when RULESETS_URL is unset", async () => {
    const readFileSpy = vi.spyOn(fs, "readFile");
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    await ensureRulesetsLoaded();
    expect(getAllTopics().length).toBeGreaterThan(0);
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(
      infoSpy.mock.calls.some((call) => String(call[1]).includes("Falling back to local file"))
    ).toBe(false);
    expect(
      warnSpy.mock.calls.some((call) => String(call[1]).includes("Falling back to local file"))
    ).toBe(false);

    // Advancing past the 1-hour refresh window must NOT re-read static bundled rulesets.json.
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    await ensureRulesetsLoaded();
    expect(readFileSpy).toHaveBeenCalledTimes(1);
  });

  it("falls back to bundled rulesets and logs a warning only when an explicit RULESETS_URL fails", async () => {
    vi.useRealTimers();
    process.env.RULESETS_URL = "https://rulesets.example.invalid/rulesets.json";
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => new Response("not found", { status: 404 }))
    );
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    await ensureRulesetsLoaded();
    expect(getAllTopics().length).toBeGreaterThan(0);
    expect(
      warnSpy.mock.calls.some((call) => String(call[1]).includes("Falling back to local file"))
    ).toBe(true);
  });
});

describe("B1 rulesets schema, evaluation, topic lookup, and German date contracts", () => {
  const sampleItem = (overrides: Partial<ApiResultItem> = {}): ApiResultItem => ({
    channel: "ARD",
    topic: "Test",
    title: "Testfolge",
    description: "",
    filmlisteTimestamp: 1_780_876_800, // 2026-06-08T00:00:00Z
    duration: 2700,
    size: 500_000_000,
    url_website: "https://example.invalid/ep",
    url_video: "https://example.invalid/ep.mp4",
    url_video_hd: "",
    url_video_low: "",
    ...overrides,
  });

  it("validates all 110 real bundled data/rulesets.json entries against save & dry-run schemas", async () => {
    const raw = await fs.readFile(path.join(process.cwd(), "data/rulesets.json"), "utf8");
    const bundled = JSON.parse(raw) as Ruleset[];
    expect(bundled.length).toBeGreaterThanOrEqual(110);

    let normalizedLowerThan = 0;
    let distinctTvdbIds = 0;
    let nullTvdbEntries = 0;

    for (const rule of bundled) {
      const tvdbId = resolveRulesetTvdbId(rule);
      const rawFilters = JSON.parse(rule.filters || "[]") as Array<{ type?: string }>;
      const rawTitleRules = JSON.parse(rule.titleRegexRules || "[]") as unknown[];

      if (rule.media.media_tvdbId === null) {
        // Unmapped / movie rulesets (e.g. id=139 "Filme Allgemein") must NEVER leak internal mediaId row IDs.
        expect(tvdbId, `ruleset id=${rule.id} (${rule.topic})`).toBeNull();
        nullTvdbEntries++;
      } else {
        expect(tvdbId).toBe(rule.media.media_tvdbId);
        if (rule.media.media_tvdbId !== rule.mediaId) distinctTvdbIds++;
        const saveParsed = rulesetSaveSchema.safeParse({
          topic: rule.topic,
          tvdbId,
          showName: rule.media.media_name,
          germanName: rule.media.media_name,
          matchingStrategy: rule.matchingStrategy,
          filters: rawFilters,
          episodeRegex: rule.episodeRegex ?? "",
          seasonRegex: rule.seasonRegex ?? "",
          titleRegexRules: rawTitleRules,
        });
        expect(saveParsed.success, `ruleset id=${rule.id} (${rule.topic}) saveSchema`).toBe(true);
        if (saveParsed.success && rawFilters.some((f) => f.type === "LowerThan")) {
          normalizedLowerThan++;
          expect(saveParsed.data.filters.some((f) => f.type === "LessThan")).toBe(true);
          expect(saveParsed.data.filters.some((f) => (f.type as string) === "LowerThan")).toBe(
            false
          );
        }
      }

      const testParsed = rulesetTestSchema.safeParse({
        topic: rule.topic,
        matchingStrategy: rule.matchingStrategy,
        filters: rawFilters,
        episodeRegex: rule.episodeRegex ?? "",
        seasonRegex: rule.seasonRegex ?? "",
        titleRegexRules: rawTitleRules,
      });
      expect(testParsed.success, `ruleset id=${rule.id} (${rule.topic}) testSchema`).toBe(true);
    }

    expect(normalizedLowerThan).toBeGreaterThanOrEqual(1);
    expect(distinctTvdbIds).toBeGreaterThanOrEqual(100);
    expect(nullTvdbEntries).toBeGreaterThanOrEqual(1);

    // Ensure movie/unmapped ruleset with mediaId=83 & media_tvdbId=null is NOT matched for TVDB ID 83
    clearRulesetsMemoryCache();
    await ensureRulesetsLoaded();
    const movieRule = bundled.find((r) => r.media.media_tvdbId === null)!;
    expect(getRulesetsForTopicAndTvdbId(movieRule.topic, movieRule.mediaId)).toEqual([]);
  });

  it("supports legacy LowerThan filters, raw non-duration numeric comparisons, and RundfunkArr static S/E literals", () => {
    // Doctor Who legacy "LowerThan" on duration (minutes -> seconds)
    const legacyLowerThanFilter = {
      attribute: "duration",
      type: "LowerThan",
      value: "50",
    } as unknown as Filter;
    expect(filterMatches(sampleItem({ duration: 2400 }), legacyLowerThanFilter)).toBe(true);
    expect(filterMatches(sampleItem({ duration: 3600 }), legacyLowerThanFilter)).toBe(false);

    // Non-duration numeric fields (size / filmlisteTimestamp) must NEVER be multiplied by 60
    expect(
      filterMatches(sampleItem({ size: 2000 }), {
        attribute: "size",
        type: MatchType.GreaterThan,
        value: "1000",
      })
    ).toBe(true);
    expect(
      filterMatches(sampleItem({ size: 500 }), {
        attribute: "size",
        type: MatchType.LessThan,
        value: "1000",
      })
    ).toBe(true);

    // Static coordinate literals in bundled rulesets (Donna Leon, Der Schwarm, Lass dich überwachen!)
    expect(
      extractValueUsingRegex(sampleItem({ title: "Donna Leon - Venezianisches Finale" }), "S01")
    ).toBe("01");
    expect(extractValueUsingRegex(sampleItem({ title: "Lass dich überwachen!" }), "S2024")).toBe(
      "2024"
    );
    expect(extractValueUsingRegex(sampleItem({ title: "Lass dich überwachen!" }), "E02")).toBe(
      "02"
    );
    expect(
      extractValueUsingRegex(sampleItem({ title: "Normal S03/E12" }), "(?<=S)(\\d{1,4})(?=/E)")
    ).toBe("03");
    const staticDryRun = evaluateRulesetDraftAgainstItem(
      sampleItem({ topic: "Lass dich überwachen!", title: "Lass dich überwachen! vom 05.05.2024" }),
      {
        topic: "Lass dich überwachen!",
        matchingStrategy: MatchingStrategy.SeasonAndEpisodeNumber,
        filters: [],
        seasonRegex: "S2024",
        episodeRegex: "E02",
        titleRegexRules: [],
      }
    );
    expect(staticDryRun).toMatchObject({ matched: true, season: 2024, episode: 2 });
  });

  it("distinguishes ItemTitleExact from ItemTitleIncludes and folds German umlauts", () => {
    const episodes: TvdbData["episodes"] = [
      {
        name: "Große Freiheit",
        seasonNumber: 1,
        episodeNumber: 1,
        aired: null,
        runtime: 45,
      },
    ];

    // Exact rejects substring matches; Includes accepts unambiguous whole-word containment
    expect(
      matchRulesetEpisodeByTitle("Große Freiheit - Making Of", episodes, "strict", 1, "exact")
    ).toBeNull();
    expect(
      matchRulesetEpisodeByTitle("Große Freiheit - Making Of", episodes, "strict", 1, "includes")
        ?.episodeNumber
    ).toBe(1);
    // Umlaut/ß folding works cleanly in both modes
    expect(
      matchRulesetEpisodeByTitle("Grosse Freiheit", episodes, "strict", 1, "exact")?.episodeNumber
    ).toBe(1);
  });

  it("matches bundled rulesets with normalized topic keys while keeping original display topics", async () => {
    clearRulesetsMemoryCache();
    await ensureRulesetsLoaded();

    const exact = getRulesetsForTopic("heute-show");
    expect(exact.length).toBeGreaterThan(0);
    const normalized = getRulesetsForTopic("  HEUTE SHOW ");
    expect(normalized).toEqual(exact);
    const tvdbId = resolveRulesetTvdbId(exact[0]);
    expect(tvdbId).not.toBeNull();
    expect(getRulesetsForTopicAndTvdbId("HEUTE-SHOW", tvdbId!)).toHaveLength(exact.length);
  });

  it("parses single-digit German dates, uses Europe/Berlin broadcastAt in dry-run, and compares UTC calendar days", () => {
    const d1 = parseGermanDate("7.6.2024");
    const d2 = parseGermanDate("7. Juni 2024");
    const d3 = parseGermanDate("7.Juni 2024");
    expect(d1?.toISOString()).toBe("2024-06-07T00:00:00.000Z");
    expect(d2?.toISOString()).toBe("2024-06-07T00:00:00.000Z");
    expect(d3?.toISOString()).toBe("2024-06-07T00:00:00.000Z");
    expect(parseGermanDate("31.02.2024")).toBeNull();

    // 2026-06-07T22:30:00Z is 2026-06-08 00:30 in Europe/Berlin (CEST)
    const lateUtc = new Date("2026-06-07T22:30:00Z");
    expect(formatBerlinCalendarDate(lateUtc)).toBe("2026-06-08");

    const draftResult = evaluateRulesetDraftAgainstItem(
      sampleItem({
        title: "Ohne Datum im Titel",
        filmlisteTimestamp: Math.floor(new Date("2026-06-20T12:00:00Z").getTime() / 1000),
        contentDates: {
          broadcastAt: Math.floor(lateUtc.getTime() / 1000),
          catalogueUpdatedAt: Math.floor(new Date("2026-06-20T12:00:00Z").getTime() / 1000),
        },
      }),
      {
        topic: "Test",
        matchingStrategy: MatchingStrategy.ItemTitleEqualsAirdate,
        filters: [],
        episodeRegex: "",
        seasonRegex: "",
        titleRegexRules: [],
      }
    );
    expect(draftResult.matched).toBe(true);
    expect(draftResult.extractedAirDate).toBe("2026-06-08");

    const show: TvdbData = {
      id: 99,
      name: "Daily",
      germanName: "Daily",
      aliases: [],
      episodes: [
        {
          name: "Sendung",
          seasonNumber: 2026,
          episodeNumber: 1,
          aired: new Date("2026-06-08T00:00:00.000Z"),
          runtime: 30,
        },
      ],
    };
    expect(findEpisodeByAirDate(show, parseGermanDate("2026-06-08")!)?.episodeNumber).toBe(1);
    expect(findEpisodeByAirDate(show, parseGermanDate("2026-06-07")!)).toBeUndefined();
  });

  it("supports NotContains, NotRegex, caseInsensitive regex flags, and ReDoS guards (Welle 1 P3)", async () => {
    const { filterMatches, rulesetFilterSchema } = await import("./ruleset-eval");
    const { MatchType } = await import("@/types");

    const teaser = sampleItem({ title: "Tatort - Trailer zur Folge" });
    const full = sampleItem({ title: "Tatort - Borowski im Regen" });

    expect(
      filterMatches(teaser, {
        attribute: "title",
        type: MatchType.NotContains,
        value: "trailer",
      })
    ).toBe(false);
    expect(
      filterMatches(full, {
        attribute: "title",
        type: MatchType.NotContains,
        value: "trailer",
      })
    ).toBe(true);

    // Case-sensitive by default vs explicit caseInsensitive: true
    expect(
      filterMatches(teaser, {
        attribute: "title",
        type: MatchType.Regex,
        value: "trailer",
      })
    ).toBe(false);
    expect(
      filterMatches(teaser, {
        attribute: "title",
        type: MatchType.Regex,
        value: "trailer",
        caseInsensitive: true,
      })
    ).toBe(true);
    expect(
      filterMatches(teaser, {
        attribute: "title",
        type: MatchType.NotRegex,
        value: "trailer|vorschau",
        caseInsensitive: true,
      })
    ).toBe(false);
    expect(
      filterMatches(full, {
        attribute: "title",
        type: MatchType.NotRegex,
        value: "trailer|vorschau",
        caseInsensitive: true,
      })
    ).toBe(true);

    // Schema accepts NotContains / NotRegex / caseInsensitive and rejects unsafe ReDoS NotRegex
    expect(
      rulesetFilterSchema.safeParse({
        attribute: "title",
        type: "NotRegex",
        value: "trailer",
        caseInsensitive: true,
      }).success
    ).toBe(true);
    expect(
      rulesetFilterSchema.safeParse({
        attribute: "title",
        type: "NotRegex",
        value: "(a+)+$",
      }).success
    ).toBe(false);
  });
});
