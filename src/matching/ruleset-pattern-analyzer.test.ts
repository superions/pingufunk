import { describe, expect, it } from "vitest";
import { parseGermanDate } from "@/lib/german-date";
import { PingufunkError } from "@/lib/errors";
import { dedupeRssCandidates } from "@/orchestration/sonarr-rss-inventory";
import { MatchingStrategy, type ApiResultItem, type TvdbData } from "@/types";
import {
  convertDbRulesetToRuleset,
  detectMatchingStrategy,
  findBestMatchingTopic,
  generateRegexPatterns,
  parseRulesetMatchingStrategy,
} from "./ruleset-pattern-analyzer";
import { buildTitleFromRegexRules, rulesetSaveSchema } from "./ruleset-eval";

function makeItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "ARTE",
    topic: "Borgen",
    title: "Folge 1 (S01/E01)",
    description: "",
    filmlisteTimestamp: 1_700_000_000,
    duration: 3600,
    size: 500,
    url_website: "https://www.arte.tv/de/videos/123456-001-A/borgen/",
    url_video: "https://cdn.example/video.mp4",
    url_video_hd: "",
    url_video_low: "",
    ...overrides,
  };
}

describe("ruleset-pattern-analyzer & edition-safe RSS deduplication (E4.4)", () => {
  it("validates matchingStrategy strictly via Zod and rejects invalid values fail-closed", () => {
    expect(parseRulesetMatchingStrategy("SeasonAndEpisodeNumber")).toBe("SeasonAndEpisodeNumber");
    expect(parseRulesetMatchingStrategy("ItemTitleIncludes")).toBe("ItemTitleIncludes");

    expect(() => parseRulesetMatchingStrategy("ArbitraryLegacyStrategy")).toThrow(PingufunkError);
    expect(() =>
      convertDbRulesetToRuleset({
        id: "12345678-1234-1234-1234-123456789012",
        topic: "Tatort",
        tvdbId: 83214,
        showName: "Tatort",
        germanName: "Tatort",
        matchingStrategy: "CorruptStrategy",
        filters: "[]",
        episodeRegex: "",
        seasonRegex: "",
        titleRegexRules: "[]",
      })
    ).toThrow(PingufunkError);
  });

  it("detects strategy and generates expected regex patterns across formats", () => {
    const seItems = [
      makeItem({ title: "Borgen (S01/E01)" }),
      makeItem({ title: "Borgen (S01/E02)" }),
      makeItem({ title: "Borgen (S01/E03)" }),
    ];
    expect(detectMatchingStrategy(seItems, "Borgen")).toBe(MatchingStrategy.SeasonAndEpisodeNumber);
    expect(
      generateRegexPatterns(seItems, MatchingStrategy.SeasonAndEpisodeNumber, "Borgen")
    ).toEqual({
      episodeRegex: "(?<=E)(\\d{1,4})(?=\\))",
      seasonRegex: "(?<=S)(\\d{1,4})(?=/E)",
      titleRegexRules: "[]",
    });

    const dateItems = [
      makeItem({ title: "Tagesschau vom 15.01.2026" }),
      makeItem({ title: "Tagesschau vom 16.01.2026" }),
      makeItem({ title: "Tagesschau vom 17.01.2026" }),
    ];
    expect(detectMatchingStrategy(dateItems, "Tagesschau")).toBe("ItemTitleEqualsAirdate");

    // Staffel X, Episode Y and written German dates ("7. Juni 2024")
    const staffelEpisodeItems = [
      makeItem({ topic: "Doku", title: "Staffel 2, Episode 4: Tiefsee" }),
      makeItem({ topic: "Doku", title: "Staffel 2, Episode 5: Vulkan" }),
      makeItem({ topic: "Doku", title: "Staffel 2, Episode 6: Gletscher" }),
    ];
    expect(detectMatchingStrategy(staffelEpisodeItems, "Doku")).toBe(
      MatchingStrategy.SeasonAndEpisodeNumber
    );
    expect(
      generateRegexPatterns(staffelEpisodeItems, MatchingStrategy.SeasonAndEpisodeNumber, "Doku")
    ).toEqual({
      seasonRegex: "Staffel\\s*(\\d+)",
      episodeRegex: "Episode\\s*(\\d+)",
      titleRegexRules: "[]",
    });

    // Bare written German dates without "vom" — including umlaut month "März"
    const writtenDateItems = [
      makeItem({ topic: "Talk", title: "Talk - 7. März 2024" }),
      makeItem({ topic: "Talk", title: "Talk - 14. März 2024" }),
      makeItem({ topic: "Talk", title: "Talk - 21. März 2024" }),
    ];
    expect(detectMatchingStrategy(writtenDateItems, "Talk")).toBe("ItemTitleEqualsAirdate");
    const generatedDatePatterns = generateRegexPatterns(
      writtenDateItems,
      MatchingStrategy.ItemTitleEqualsAirdate,
      "Talk"
    );
    const parsedTitleRules = JSON.parse(generatedDatePatterns.titleRegexRules) as Array<{
      type: string;
      pattern?: string;
    }>;
    expect(parsedTitleRules).toEqual([
      {
        type: "regex",
        field: "title",
        pattern: "(\\d{1,2}\\.\\s*[A-Za-zÄÖÜäöüß]+\\s+\\d{4})",
      },
    ]);
    expect(
      rulesetSaveSchema.safeParse({
        topic: "Talk",
        tvdbId: 12345,
        showName: "Talk",
        germanName: "Talk",
        matchingStrategy: MatchingStrategy.ItemTitleEqualsAirdate,
        filters: [],
        episodeRegex: generatedDatePatterns.episodeRegex,
        seasonRegex: generatedDatePatterns.seasonRegex,
        titleRegexRules: parsedTitleRules,
      }).success
    ).toBe(true);
    const extracted = buildTitleFromRegexRules(
      writtenDateItems[0],
      generatedDatePatterns.titleRegexRules
    );
    expect(extracted).toBe("7. März 2024");
    expect(parseGermanDate(extracted!)?.toISOString()).toBe("2024-03-07T00:00:00.000Z");
  });

  it("preserves distinct editions sharing the same url_website while collapsing exact duplicates", () => {
    const standardDe = makeItem({
      audioLanguage: "de",
      originalVersion: false,
      audioDescription: false,
    });
    const exactDuplicate = { ...standardDe };
    const audioDesc = makeItem({
      audioLanguage: "de",
      originalVersion: false,
      audioDescription: true,
    });
    const originalVersion = makeItem({
      audioLanguage: "da",
      originalVersion: true,
      audioDescription: false,
    });
    const lowOnlySlot = makeItem({
      url_video: "",
      url_video_hd: "",
      url_video_low: "https://cdn.example/video-low.mp4",
      audioLanguage: "de",
    });

    const deduped = dedupeRssCandidates([
      standardDe,
      exactDuplicate,
      audioDesc,
      originalVersion,
      lowOnlySlot,
    ]);
    expect(deduped).toHaveLength(4);
    expect(deduped.filter((i) => i.audioDescription)).toHaveLength(1);
    expect(deduped.filter((i) => i.originalVersion)).toHaveLength(1);
    expect(deduped.filter((i) => i.url_video_low.endsWith("video-low.mp4"))).toHaveLength(1);
  });

  it("matches topics in findBestMatchingTopic across hyphen, umlaut, and ß normalization", () => {
    const show: TvdbData = {
      id: 77777,
      name: "Die Rosenheim-Cops",
      germanName: "Die Rosenheim-Cops",
      aliases: [{ name: "Großstadtrevier", language: "deu" }],
      episodes: [],
    };
    const dashResult = findBestMatchingTopic(
      [
        {
          channel: "ZDF",
          topic: "Die Rosenheim Cops",
          title: "Ein Mord",
          description: "",
          filmlisteTimestamp: 1_700_000_000,
          duration: 2700,
          size: 0,
          url_website: "",
          url_video: "https://example.invalid/a.mp4",
          url_video_hd: "",
          url_video_low: "",
        },
      ],
      show
    );
    expect(dashResult).toBe("Die Rosenheim Cops");

    const eszettSeasonResult = findBestMatchingTopic(
      [
        {
          channel: "ARD",
          topic: "Grossstadtrevier Staffel 36",
          title: "Folge 1",
          description: "",
          filmlisteTimestamp: 1_700_000_000,
          duration: 2700,
          size: 0,
          url_website: "",
          url_video: "https://example.invalid/b.mp4",
          url_video_hd: "",
          url_video_low: "",
        },
      ],
      show
    );
    expect(eszettSeasonResult).toBe("Grossstadtrevier Staffel 36");
  });
});
