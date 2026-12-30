import { describe, expect, it } from "vitest";
import { PingufunkError } from "@/lib/errors";
import { dedupeRssCandidates } from "@/orchestration/sonarr-rss-inventory";
import { MatchingStrategy, type ApiResultItem } from "@/types";
import {
  convertDbRulesetToRuleset,
  detectMatchingStrategy,
  generateRegexPatterns,
  parseRulesetMatchingStrategy,
} from "./ruleset-pattern-analyzer";
import { rulesetSaveSchema } from "./ruleset-eval";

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

    // R3.1a: "Staffel X ... Episode Y" and bare German month-name date patterns
    const staffelEpisode = [
      makeItem({ title: "Krimi - Staffel 2 Episode 4" }),
      makeItem({ title: "Krimi - Staffel 2 Episode 5" }),
      makeItem({ title: "Krimi - Staffel 2 Episode 6" }),
    ];
    expect(
      generateRegexPatterns(staffelEpisode, MatchingStrategy.SeasonAndEpisodeNumber, "Krimi")
    ).toEqual({
      episodeRegex: "Episode\\s*(\\d+)",
      seasonRegex: "Staffel\\s*(\\d+)",
      titleRegexRules: "[]",
    });

    const monthNameDate = [makeItem({ title: "Extra 3 - 5. März 2026" })];
    expect(
      generateRegexPatterns(monthNameDate, MatchingStrategy.ItemTitleEqualsAirdate, "Extra 3")
    ).toEqual({
      episodeRegex: "",
      seasonRegex: "",
      titleRegexRules: JSON.stringify([
        {
          type: "regex",
          field: "title",
          pattern: "(\\d{1,2}\\.\\s*[A-Za-zÄÖÜäöüß]+\\s*\\d{4})",
        },
      ]),
    });

    // R3.1a: Every generated strategy output (incl. ItemTitleExact & ItemTitleIncludes) must pass strict rulesetSaveSchema
    const strategyCases: Array<[MatchingStrategy, ApiResultItem[], string]> = [
      [MatchingStrategy.SeasonAndEpisodeNumber, seItems, "Borgen"],
      [MatchingStrategy.ItemTitleEqualsAirdate, dateItems, "Tagesschau"],
      [MatchingStrategy.ByAbsoluteEpisodeNumber, [makeItem({ title: "Serie Folge 12" })], "Serie"],
      [
        MatchingStrategy.ItemTitleExact,
        [makeItem({ title: "Tatort: Grauroter Morgen" })],
        "Tatort",
      ],
      [
        MatchingStrategy.ItemTitleExact,
        [makeItem({ title: "Tatort - Grauroter Morgen" })],
        "Tatort",
      ],
      [
        MatchingStrategy.ItemTitleIncludes,
        [makeItem({ title: "Spezial: Grauroter Morgen" })],
        "Tatort",
      ],
      [
        MatchingStrategy.ItemTitleIncludes,
        [makeItem({ title: "Spezial - Grauroter Morgen" })],
        "Tatort",
      ],
      [MatchingStrategy.ItemTitleIncludes, [makeItem({ title: "Ohne Trennzeichen" })], "Tatort"],
    ];
    for (const [strategy, items, topic] of strategyCases) {
      const patterns = generateRegexPatterns(items, strategy, topic);
      const parsed = rulesetSaveSchema.parse({
        topic,
        tvdbId: 83214,
        showName: topic,
        matchingStrategy: strategy,
        filters: '[{"attribute":"duration","type":"GreaterThan","value":"15"}]',
        ...patterns,
      });
      expect(parsed.matchingStrategy).toBe(strategy);
    }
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
});
