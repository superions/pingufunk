import { z } from "zod";
import { PingufunkError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/lib/ruleset-identity";
import { normalizeTopicKey } from "./title-normalize";
import { MatchingStrategy, type ApiResultItem, type Ruleset, type TvdbData } from "@/types";

const MAX_SAMPLE_TITLES = 15;
const PATTERN_INSPECTION_LIMIT = 5;
const MIN_EPISODE_SAMPLES = 3;
const MIN_COLON_RATIO = 0.3;

const SEASON_EPISODE_PATTERNS = [
  /\(S(\d{1,4})\/E(\d{1,4})\)/,
  /\bS(\d{1,4})E(\d{1,4})\b/,
  /Staffel\s*(\d+).*Folge\s*(\d+)/i,
  /Staffel\s*(\d+).*Episode\s*(\d+)/i,
];

const DATE_PATTERNS = [
  /vom\s+(\d{1,2}\.\s*[A-Za-zÄÖÜäöüß]+\s+\d{4})/,
  /vom\s+(\d{1,2}\.\d{1,2}\.\d{4})/,
  /\b(\d{1,2}\.\d{1,2}\.\d{4})\b/,
  /\b(\d{1,2}\.\s*[A-Za-zÄÖÜäöüß]+\s+\d{4})\b/,
];

const ABSOLUTE_EPISODE_PATTERNS = [/Episode\s*(\d+)/i, /(?<!\/)Folge\s*(\d+)/i, /Teil\s*(\d+)/i];

const rulesetMatchingStrategySchema = z.enum(MatchingStrategy);

/** Validate a stored or candidate matchingStrategy strictly via Zod (fail-closed). */
export function parseRulesetMatchingStrategy(value: unknown): MatchingStrategy {
  const parsed = rulesetMatchingStrategySchema.safeParse(value);
  if (!parsed.success) {
    throw new PingufunkError(`Invalid ruleset matchingStrategy: ${String(value)}`, {
      code: "INVALID_RULESET_STRATEGY",
      httpStatus: 400,
    });
  }
  return parsed.data;
}

export function findBestMatchingTopic(results: ApiResultItem[], showInfo: TvdbData): string | null {
  if (results.length === 0) return null;
  const topics = [...new Set(results.map((r) => r.topic))];
  const searchNames = [showInfo.germanName, showInfo.name, ...showInfo.aliases.map((a) => a.name)]
    .filter((value): value is string => Boolean(value && value.trim()))
    .map((value) => normalizeTopicKey(value))
    .filter(Boolean);

  for (const topic of topics) {
    const topicKey = normalizeTopicKey(topic);
    if (searchNames.some((name) => topicKey === name)) {
      logger.info("RulesetGenerator", `Exact topic match: "${topic}"`);
      return topic;
    }
  }

  // Only a season-decorated verified name is a safe non-exact owned topic.
  for (const topic of topics) {
    const topicKey = normalizeTopicKey(topic);
    for (const name of searchNames) {
      if (
        topicKey.startsWith(`${name} staffel `) &&
        /^\d+$/.test(topicKey.slice(name.length + 9))
      ) {
        logger.info("RulesetGenerator", `Partial topic match: "${topic}"`);
        return topic;
      }
    }
  }

  const sharedTopics = topics.filter(
    (topic) =>
      isSharedSeriesTopic(topic) &&
      results.some((item) => item.topic === topic && hasSharedTopicSeriesEvidence(item, showInfo))
  );
  if (sharedTopics.length === 1) return sharedTopics[0];

  logger.info("RulesetGenerator", `No matching topic found. Available: ${topics.join(", ")}`);
  return null;
}

interface StrategyAnalysis {
  seasonEpisodeCount: number;
  dateCount: number;
  absoluteEpisodeCount: number;
  topicPrefixCount: number;
  colonSeparatorCount: number;
}

interface DbRulesetRecord {
  id: string;
  topic: string;
  tvdbId: number;
  showName: string;
  germanName: string | null;
  matchingStrategy: string;
  filters: string;
  episodeRegex: string;
  seasonRegex: string;
  titleRegexRules: string;
}

function analyzeResults(results: ApiResultItem[], topic: string): StrategyAnalysis {
  const analysis: StrategyAnalysis = {
    seasonEpisodeCount: 0,
    dateCount: 0,
    absoluteEpisodeCount: 0,
    topicPrefixCount: 0,
    colonSeparatorCount: 0,
  };
  const topicLower = topic.toLowerCase();

  for (const result of results.slice(0, MAX_SAMPLE_TITLES)) {
    const title = result.title;
    if (SEASON_EPISODE_PATTERNS.some((pattern) => pattern.test(title))) {
      analysis.seasonEpisodeCount++;
    }
    if (DATE_PATTERNS.some((pattern) => pattern.test(title))) {
      analysis.dateCount++;
    }
    if (ABSOLUTE_EPISODE_PATTERNS.some((pattern) => pattern.test(title))) {
      analysis.absoluteEpisodeCount++;
    }
    if (title.toLowerCase().startsWith(topicLower)) {
      analysis.topicPrefixCount++;
    }
    if (title.includes(":") || title.includes(" - ")) {
      analysis.colonSeparatorCount++;
    }
  }
  return analysis;
}

export function detectMatchingStrategy(results: ApiResultItem[], topic: string): MatchingStrategy {
  if (results.length === 0) return MatchingStrategy.ItemTitleIncludes;

  const analysis = analyzeResults(results, topic);
  const total = results.slice(0, MAX_SAMPLE_TITLES).length;

  logger.info(
    "RulesetGenerator",
    `Analysis: seasonEp=${analysis.seasonEpisodeCount}, date=${analysis.dateCount}, absEp=${analysis.absoluteEpisodeCount}, topicPrefix=${analysis.topicPrefixCount}, colon=${analysis.colonSeparatorCount}`
  );

  if (
    analysis.seasonEpisodeCount >= MIN_EPISODE_SAMPLES &&
    analysis.seasonEpisodeCount > analysis.dateCount
  ) {
    return MatchingStrategy.SeasonAndEpisodeNumber;
  }
  if (
    analysis.dateCount >= MIN_EPISODE_SAMPLES &&
    analysis.dateCount > analysis.seasonEpisodeCount
  ) {
    return MatchingStrategy.ItemTitleEqualsAirdate;
  }
  if (analysis.absoluteEpisodeCount >= MIN_EPISODE_SAMPLES) {
    return MatchingStrategy.ByAbsoluteEpisodeNumber;
  }
  if (
    analysis.topicPrefixCount >= MIN_EPISODE_SAMPLES &&
    analysis.colonSeparatorCount >= total * MIN_COLON_RATIO
  ) {
    return MatchingStrategy.ItemTitleExact;
  }
  return MatchingStrategy.ItemTitleIncludes;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function generateRegexPatterns(
  results: ApiResultItem[],
  strategy: MatchingStrategy,
  topic: string
): { episodeRegex: string; seasonRegex: string; titleRegexRules: string } {
  const escapedTopic = escapeRegex(topic);
  const sample = results.slice(0, PATTERN_INSPECTION_LIMIT);

  if (strategy === "SeasonAndEpisodeNumber") {
    for (const result of sample) {
      if (/\(S\d{1,4}\/E\d{1,4}\)/.test(result.title)) {
        return {
          episodeRegex: "(?<=E)(\\d{1,4})(?=\\))",
          seasonRegex: "(?<=S)(\\d{1,4})(?=/E)",
          titleRegexRules: "[]",
        };
      }
      if (/\bS\d{1,4}E\d{1,4}\b/.test(result.title)) {
        return {
          episodeRegex: "(?<=E)(\\d{1,4})",
          seasonRegex: "(?<=S)(\\d{1,4})(?=E)",
          titleRegexRules: "[]",
        };
      }
      if (/Staffel\s*\d+.*Folge\s*\d+/i.test(result.title)) {
        return {
          episodeRegex: "Folge\\s*(\\d+)",
          seasonRegex: "Staffel\\s*(\\d+)",
          titleRegexRules: "[]",
        };
      }
      if (/Staffel\s*\d+.*Episode\s*\d+/i.test(result.title)) {
        return {
          episodeRegex: "Episode\\s*(\\d+)",
          seasonRegex: "Staffel\\s*(\\d+)",
          titleRegexRules: "[]",
        };
      }
    }
  }

  if (strategy === "ItemTitleEqualsAirdate") {
    for (const result of sample) {
      if (/vom\s+\d{1,2}\.\s*[A-Za-zÄÖÜäöüß]+\s+\d{4}/.test(result.title)) {
        return {
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: JSON.stringify([
            {
              type: "regex",
              field: "title",
              pattern: "vom\\s+(\\d{1,2}\\.\\s*[A-Za-zÄÖÜäöüß]+\\s+\\d{4})",
            },
          ]),
        };
      }
      if (/vom\s+\d{1,2}\.\d{1,2}\.\d{4}/.test(result.title)) {
        return {
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: JSON.stringify([
            { type: "regex", field: "title", pattern: "vom\\s+(\\d{1,2}\\.\\d{1,2}\\.\\d{4})" },
          ]),
        };
      }
      if (/\b\d{1,2}\.\d{1,2}\.\d{4}\b/.test(result.title)) {
        return {
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: JSON.stringify([
            { type: "regex", field: "title", pattern: "(\\d{1,2}\\.\\d{1,2}\\.\\d{4})" },
          ]),
        };
      }
      if (/\b\d{1,2}\.\s*[A-Za-zÄÖÜäöüß]+\s+\d{4}\b/.test(result.title)) {
        return {
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: JSON.stringify([
            {
              type: "regex",
              field: "title",
              pattern: "(\\d{1,2}\\.\\s*[A-Za-zÄÖÜäöüß]+\\s+\\d{4})",
            },
          ]),
        };
      }
    }
  }

  if (strategy === "ByAbsoluteEpisodeNumber") {
    for (const result of sample) {
      if (/Episode\s*\d+/i.test(result.title)) {
        return { episodeRegex: "Episode\\s*(\\d+)", seasonRegex: "", titleRegexRules: "[]" };
      }
      if (/Folge\s*\d+/i.test(result.title)) {
        return { episodeRegex: "Folge\\s*(\\d+)", seasonRegex: "", titleRegexRules: "[]" };
      }
      if (/Teil\s*\d+/i.test(result.title)) {
        return { episodeRegex: "Teil\\s*(\\d+)", seasonRegex: "", titleRegexRules: "[]" };
      }
    }
  }

  if (strategy === "ItemTitleExact") {
    for (const result of sample) {
      if (result.title.includes(":")) {
        return {
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: JSON.stringify([
            { type: "regex", field: "title", pattern: `^${escapedTopic}[^:]*:\\s*(.+)` },
          ]),
        };
      }
      if (result.title.includes(" - ")) {
        return {
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: JSON.stringify([
            { type: "regex", field: "title", pattern: `^${escapedTopic}[^-]*-\\s*(.+)` },
          ]),
        };
      }
    }
  }

  // ItemTitleIncludes fallback: extract episode title after the last colon/dash without anchoring on topic.
  for (const result of sample) {
    if (result.title.includes(":")) {
      return {
        episodeRegex: "",
        seasonRegex: "",
        titleRegexRules: JSON.stringify([
          { type: "regex", field: "title", pattern: ":\\s*([^:]+)$" },
        ]),
      };
    }
    if (result.title.includes(" - ")) {
      return {
        episodeRegex: "",
        seasonRegex: "",
        titleRegexRules: JSON.stringify([
          { type: "regex", field: "title", pattern: "-\\s*([^-]+)$" },
        ]),
      };
    }
  }

  return {
    episodeRegex: "",
    seasonRegex: "",
    titleRegexRules: JSON.stringify([{ type: "regex", field: "title", pattern: "(.+)" }]),
  };
}

/** Map a persisted GeneratedRuleset row to runtime Ruleset with strict strategy validation. */
export function convertDbRulesetToRuleset(dbRuleset: DbRulesetRecord): Ruleset {
  return {
    id: parseInt(dbRuleset.id.replace(/-/g, "").slice(0, 8), 16) || 99999,
    mediaId: dbRuleset.tvdbId,
    topic: dbRuleset.topic,
    priority: 0,
    filters: dbRuleset.filters,
    titleRegexRules: dbRuleset.titleRegexRules,
    episodeRegex: dbRuleset.episodeRegex || null,
    seasonRegex: dbRuleset.seasonRegex || null,
    matchingStrategy: parseRulesetMatchingStrategy(dbRuleset.matchingStrategy),
    media: {
      media_id: dbRuleset.tvdbId,
      media_name: dbRuleset.showName,
      media_type: "show",
      media_tvdbId: dbRuleset.tvdbId,
      media_tmdbId: null,
      media_imdbId: null,
    },
  };
}
