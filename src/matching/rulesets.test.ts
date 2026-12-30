import { promises as fs } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import { logger } from "@/lib/logger";

const { getGeneratedRulesetsMock, generateRulesetForShowMock, getGeneratedRulesetByTvdbIdMock } =
  vi.hoisted(() => ({
    getGeneratedRulesetsMock: vi.fn(async (): Promise<Ruleset[]> => []),
    generateRulesetForShowMock: vi.fn(async (): Promise<Ruleset | null> => null),
    getGeneratedRulesetByTvdbIdMock: vi.fn(async (): Promise<Ruleset | null> => null),
  }));

vi.mock("@/matching/ruleset-generator", () => ({
  getGeneratedRulesets: getGeneratedRulesetsMock,
  generateRulesetForShow: generateRulesetForShowMock,
  getGeneratedRulesetByTvdbId: getGeneratedRulesetByTvdbIdMock,
}));

import {
  clearRulesetsMemoryCache,
  ensureRulesetsLoaded,
  getAllTopics,
  getBundledRulesets,
  getRulesetsForTopic,
  getRulesetsForTopicAndTvdbId,
  loadGeneratedRulesets,
} from "./rulesets";
import {
  buildTitleFromRegexRules,
  evaluateRulesetDraftAgainstItem,
  filterMatches,
  rulesetSaveSchema,
  rulesetTestSchema,
} from "./ruleset-eval";
import { evaluateSingleRulesetForShow } from "./series-rulesets";
import {
  MatchingStrategy,
  type ApiResultItem,
  type Filter,
  type Ruleset,
  type TvdbData,
} from "@/types";

describe("Rulesets loading and hourly refresh hygiene (P2.4)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));
    clearRulesetsMemoryCache();
    delete process.env.RULESETS_URL;
  });

  afterEach(() => {
    setHostLookupImplementationForTests(null);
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

  it("blocks private, metadata, and DNS-rebinding RULESETS_URL targets before fetch (R1.1)", async () => {
    vi.useRealTimers();
    const fetchSpy = vi.fn<typeof globalThis.fetch>(() => {
      throw new Error("Unsafe RULESETS_URL must never call fetch");
    });
    vi.stubGlobal("fetch", fetchSpy);
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    for (const unsafeUrl of [
      "http://10.0.0.5/rulesets.json",
      "http://169.254.169.254/latest/meta-data/",
      "http://192.168.1.50/rulesets.json",
    ]) {
      clearRulesetsMemoryCache();
      process.env.RULESETS_URL = unsafeUrl;
      await ensureRulesetsLoaded();
      expect(getAllTopics().length).toBeGreaterThan(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    }

    clearRulesetsMemoryCache();
    process.env.RULESETS_URL = "https://rebind-rulesets.example/rulesets.json";
    setHostLookupImplementationForTests(async () => [{ address: "127.0.0.1", family: 4 }]);
    await ensureRulesetsLoaded();
    expect(getAllTopics().length).toBeGreaterThan(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("normalizes all 110 bundled rulesets to canonical media_tvdbId, LowerThan -> LessThan, and normalized topic lookups (R3.1a)", async () => {
    vi.useRealTimers();
    await ensureRulesetsLoaded();

    const allTopics = getAllTopics();
    expect(allTopics.length).toBeGreaterThanOrEqual(50);

    // Every bundled ruleset with a TVDB ID must expose that canonical TVDB ID on mediaId.
    for (const topic of allTopics) {
      for (const rule of getRulesetsForTopic(topic)) {
        if (rule.media?.media_tvdbId !== null) {
          expect(rule.mediaId, `ruleset ${rule.id} (${rule.topic})`).toBe(rule.media.media_tvdbId);
        }
      }
    }

    // Real bundled fixture: Feuer & Flamme (seed mediaId: 2, canonical media_tvdbId: 329324)
    // Case/whitespace-insensitive normalized topic lookup must match cleanly.
    const feuer = getRulesetsForTopicAndTvdbId("  feuer & flamme ", 329324);
    expect(feuer.length).toBeGreaterThanOrEqual(1);
    expect(feuer[0].mediaId).toBe(329324);

    // Real bundled fixture: Doctor Who (id: 140, media_tvdbId: 76107, legacy "LowerThan" filter)
    const doctorWho = getRulesetsForTopicAndTvdbId("doctor who", 76107).find((r) => r.id === 140);
    expect(doctorWho).toBeDefined();
    expect(doctorWho?.mediaId).toBe(76107);
    const doctorFilters = JSON.parse(doctorWho!.filters) as Filter[];
    expect(doctorFilters.some((f) => (f.type as string) === "LowerThan")).toBe(false);
    expect(doctorFilters.some((f) => f.type === "LessThan" && String(f.value) === "30")).toBe(true);

    const baseItem: ApiResultItem = {
      channel: "ARD",
      topic: "Doctor Who",
      title: "Doctor Who (S01/E01)",
      description: "",
      filmlisteTimestamp: 1_700_000_000,
      duration: 1500, // 25 min -> passes >15 and <30
      size: 500_000_000,
      url_website: "https://www.ardmediathek.de/video/1",
      url_video: "https://cdn.example/video.mp4",
      url_video_hd: "",
      url_video_low: "",
    };
    expect(doctorFilters.every((f) => filterMatches(baseItem, f))).toBe(true);
    expect(doctorFilters.every((f) => filterMatches({ ...baseItem, duration: 2100 }, f))).toBe(
      false
    );
  });

  it("evaluates negative filters, caseInsensitive regex, extractField, seasonMap/offsets/staticSeason, and replace rules (R3.1b)", () => {
    vi.useRealTimers();
    const baseItem: ApiResultItem = {
      channel: "ARD",
      topic: "Feuer & Flamme",
      title: "Feuer & Flamme: Großbrand (S2024/E01) (Hörfassung)",
      description: "Staffel 2024 Folge 1 in Bochum",
      filmlisteTimestamp: 1_700_000_000,
      duration: 2700,
      size: 900_000_000,
      url_website: "https://www.ardmediathek.de/video/s2024-e01",
      url_video: "https://cdn.example/video.mp4",
      url_video_hd: "",
      url_video_low: "",
    };

    // NotContains excludes "Making of", NotExactMatch excludes channel "KIKA", NotRegex respects caseInsensitive
    expect(
      filterMatches(
        { ...baseItem, title: "Feuer & Flamme - Making of" },
        { attribute: "title", type: "NotContains" as Filter["type"], value: "Making of" }
      )
    ).toBe(false);
    expect(
      filterMatches(baseItem, {
        attribute: "title",
        type: "NotContains" as Filter["type"],
        value: "Making of",
      })
    ).toBe(true);
    expect(
      filterMatches(baseItem, {
        attribute: "channel",
        type: "NotExactMatch" as Filter["type"],
        value: "ARD",
      })
    ).toBe(false);
    expect(
      filterMatches(baseItem, {
        attribute: "title",
        type: "NotRegex" as Filter["type"],
        value: "großbrand",
        caseInsensitive: true,
      })
    ).toBe(false);
    expect(
      filterMatches(baseItem, {
        attribute: "title",
        type: "NotRegex" as Filter["type"],
        value: "großbrand",
        caseInsensitive: false,
      })
    ).toBe(true);
    // Unsafe/invalid NotRegex fails closed (false)
    expect(
      filterMatches(baseItem, {
        attribute: "title",
        type: "NotRegex" as Filter["type"],
        value: "(a+)+",
      })
    ).toBe(false);

    // seasonMap maps S2024E01 -> S08E01, extractField reads from description/url_website
    const mappedDraft = rulesetTestSchema.parse({
      topic: "Feuer & Flamme",
      tvdbId: 329324,
      matchingStrategy: "SeasonAndEpisodeNumber",
      filters: [{ attribute: "title", type: "NotContains", value: "Making of" }],
      seasonRegex: "Staffel\\s*(\\d{4})",
      episodeRegex: "Folge\\s*(\\d+)",
      extractField: "description",
      seasonMap: { "2024": 8 },
    });
    const mappedCandidate = evaluateRulesetDraftAgainstItem(baseItem, mappedDraft);
    expect(mappedCandidate.matched).toBe(true);
    expect(mappedCandidate.season).toBe(8);
    expect(mappedCandidate.episode).toBe(1);

    // staticSeason + episodeOffset work cleanly without seasonRegex
    const staticDraft = rulesetTestSchema.parse({
      topic: "Feuer & Flamme",
      matchingStrategy: "SeasonAndEpisodeNumber",
      episodeRegex: "e(\\d+)",
      extractField: "url_website",
      staticSeason: 8,
      episodeOffset: 2,
    });
    const staticCandidate = evaluateRulesetDraftAgainstItem(baseItem, staticDraft);
    expect(staticCandidate.matched).toBe(true);
    expect(staticCandidate.season).toBe(8);
    expect(staticCandidate.episode).toBe(3);

    // replace rule cleans title prefixes and suffixes (standalone and chained)
    const cleaned = buildTitleFromRegexRules(
      baseItem,
      JSON.stringify([
        { type: "replace", field: "title", pattern: "^Feuer & Flamme:\\s*", replacement: "" },
        {
          type: "replace",
          field: "title",
          pattern: "\\s*\\(S\\d+/E\\d+\\)\\s*\\(Hörfassung\\)$",
          replacement: "",
        },
      ])
    );
    expect(cleaned).toBe("Großbrand");

    // ReDoS validation rejects unsafe NotRegex and unsafe replace pattern
    expect(
      rulesetSaveSchema.safeParse({
        topic: "Feuer & Flamme",
        tvdbId: 329324,
        showName: "Feuer & Flamme",
        matchingStrategy: "ItemTitleExact",
        filters: [{ attribute: "title", type: "NotRegex", value: "(a+)+" }],
      }).success
    ).toBe(false);
    expect(
      rulesetSaveSchema.safeParse({
        topic: "Feuer & Flamme",
        tvdbId: 329324,
        showName: "Feuer & Flamme",
        matchingStrategy: "ItemTitleExact",
        titleRegexRules: [{ type: "replace", field: "title", pattern: "(a+)+", replacement: "" }],
      }).success
    ).toBe(false);

    // Live Stage-3 evaluator resolves S2024E01 -> S08E01 using the exact same seasonMap helper
    const show: TvdbData = {
      id: 329324,
      name: "Feuer & Flamme",
      germanName: "Feuer & Flamme",
      aliases: [],
      episodes: [
        { seasonNumber: 8, episodeNumber: 1, name: "Großbrand", aired: null, runtime: 45 },
      ],
    };
    const runtimeRule: Ruleset = {
      id: 1,
      dbId: "rule-map-1",
      mediaId: 329324,
      topic: "Feuer & Flamme",
      priority: 0,
      filters: JSON.stringify([{ attribute: "title", type: "NotContains", value: "Making of" }]),
      titleRegexRules: "[]",
      seasonRegex: "Staffel\\s*(\\d{4})",
      episodeRegex: "Folge\\s*(\\d+)",
      extractField: "description",
      seasonMap: { "2024": 8 },
      matchingStrategy: MatchingStrategy.SeasonAndEpisodeNumber,
      media: {
        media_id: 329324,
        media_name: "Feuer & Flamme",
        media_type: "show",
        media_tvdbId: 329324,
        media_tmdbId: null,
        media_imdbId: null,
      },
    };
    const liveOutcome = evaluateSingleRulesetForShow(
      baseItem,
      runtimeRule,
      show,
      300,
      20,
      "fuzzy",
      0.7
    );
    expect(liveOutcome.kind).toBe("matched");
    if (liveOutcome.kind === "matched") {
      expect(liveOutcome.match.episode.seasonNumber).toBe(8);
      expect(liveOutcome.match.episode.episodeNumber).toBe(1);
    }
  });

  it("loads sibling generated rulesets for the same (tvdbId, topic) sorted by priority and exposes bundled rulesets (R3.1b)", async () => {
    vi.useRealTimers();
    const makeRule = (dbId: string, id: number, priority: number): Ruleset => ({
      id,
      dbId,
      mediaId: 83214,
      topic: "Tatort",
      priority,
      filters: "[]",
      titleRegexRules: "[]",
      episodeRegex: "E(\\d+)",
      seasonRegex: "S(\\d+)",
      matchingStrategy: MatchingStrategy.SeasonAndEpisodeNumber,
      media: {
        media_id: 83214,
        media_name: "Tatort",
        media_type: "show",
        media_tvdbId: 83214,
        media_tmdbId: null,
        media_imdbId: null,
      },
    });
    await ensureRulesetsLoaded();
    getGeneratedRulesetsMock.mockResolvedValueOnce([
      makeRule("rule-low-prio", 101, 20),
      makeRule("rule-high-prio", 102, -5),
    ]);
    await loadGeneratedRulesets();

    const loaded = getRulesetsForTopicAndTvdbId("Tatort", 83214).filter((r) => Boolean(r.dbId));
    expect(loaded.map((r) => r.dbId)).toEqual(["rule-high-prio", "rule-low-prio"]);
    expect(getBundledRulesets().length).toBeGreaterThanOrEqual(100);
  });
});
