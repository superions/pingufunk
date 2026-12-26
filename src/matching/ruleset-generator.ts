import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { queryMediathekView } from "@/lib/mediathek-client";
import { assertWritesEnabled, writesEnabled } from "@/lib/write-gate";
import type { HttpRequestBudget } from "@/lib/fetch-retry";
import type { Ruleset, TvdbData, ApiResultItem } from "@/types";
import type { ContentSearchFn } from "@/types/provider";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/lib/ruleset-identity";

// Common German show name patterns in MediathekView
const SEASON_EPISODE_PATTERNS = [
  /\(S(\d{1,4})\/E(\d{1,4})\)/, // (S01/E01) or (S1/E1)
  /\bS(\d{1,4})E(\d{1,4})\b/, // S01E01
  /Staffel\s*(\d+).*Folge\s*(\d+)/i, // Staffel 1 Folge 1
  /Staffel\s*(\d+).*Episode\s*(\d+)/i, // Staffel 1 Episode 1
];

const DATE_PATTERNS = [
  /vom\s+(\d{1,2}\.\s*\w+\s*\d{4})/, // vom 15. Januar 2024
  /vom\s+(\d{1,2}\.\d{1,2}\.\d{4})/, // vom 15.01.2024
  /\b(\d{1,2}\.\d{1,2}\.\d{4})\b/, // 15.01.2024 (standalone)
  /\b(\d{1,2}\.\s*\w+\s*\d{4})\b/, // 15. Januar 2024 (standalone)
];

const ABSOLUTE_EPISODE_PATTERNS = [
  /Episode\s*(\d+)/i, // Episode 123
  /(?<!\/)Folge\s*(\d+)/i, // Folge 123 (but not after / as in S01/E01 Folge)
  /Teil\s*(\d+)/i, // Teil 123
];

/**
 * Search MediathekView API directly (shared client - see its own doc
 * comment for why this used to be a separate, buggy reimplementation).
 */
async function searchMediathekApi(
  query: string,
  budget?: HttpRequestBudget,
  searchContent: ContentSearchFn = queryMediathekView
): Promise<ApiResultItem[]> {
  const results = await searchContent([{ fields: ["topic"], query }], 50, {
    sortBy: "timestamp",
    future: false,
    requestBudget: budget,
  });
  if (results === null) throw new Error("Search provider unavailable");
  return results;
}

/**
 * Find the best matching topic from MediathekView results
 */
export function findBestMatchingTopic(results: ApiResultItem[], showInfo: TvdbData): string | null {
  if (results.length === 0) return null;

  // Get unique topics
  const topics = [...new Set(results.map((r) => r.topic))];

  // Try to match German name first, then English name
  const searchNames = [
    showInfo.germanName?.toLowerCase(),
    showInfo.name.toLowerCase(),
    ...showInfo.aliases.map((a) => a.name.toLowerCase()),
  ].filter(Boolean) as string[];

  // Exact match
  for (const topic of topics) {
    const topicLower = topic.toLowerCase();
    for (const name of searchNames) {
      if (topicLower === name) {
        logger.info("RulesetGenerator", `Exact topic match: "${topic}"`);
        return topic;
      }
    }
  }

  // Only a season-decorated verified name is a safe non-exact owned topic.
  for (const topic of topics) {
    const topicLower = topic.toLowerCase();
    for (const name of searchNames) {
      if (
        topicLower.startsWith(`${name} staffel `) &&
        /^\d+$/.test(topicLower.slice(name.length + 9))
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

/**
 * Analyze title patterns in results
 */
function analyzeResults(results: ApiResultItem[], topic: string): StrategyAnalysis {
  const analysis: StrategyAnalysis = {
    seasonEpisodeCount: 0,
    dateCount: 0,
    absoluteEpisodeCount: 0,
    topicPrefixCount: 0,
    colonSeparatorCount: 0,
  };

  const topicLower = topic.toLowerCase();

  for (const result of results.slice(0, 15)) {
    const title = result.title;
    const titleLower = title.toLowerCase();

    // Check for season/episode patterns
    for (const pattern of SEASON_EPISODE_PATTERNS) {
      if (pattern.test(title)) {
        analysis.seasonEpisodeCount++;
        break;
      }
    }

    // Check for date patterns
    for (const pattern of DATE_PATTERNS) {
      if (pattern.test(title)) {
        analysis.dateCount++;
        break;
      }
    }

    // Check for absolute episode patterns
    for (const pattern of ABSOLUTE_EPISODE_PATTERNS) {
      if (pattern.test(title)) {
        analysis.absoluteEpisodeCount++;
        break;
      }
    }

    // Check if title starts with topic name (e.g., "Weltspiegel extra: ...")
    if (titleLower.startsWith(topicLower)) {
      analysis.topicPrefixCount++;
    }

    // Check for colon separator pattern (e.g., "Topic: Episode Title")
    if (title.includes(":") || title.includes(" - ")) {
      analysis.colonSeparatorCount++;
    }
  }

  return analysis;
}

/**
 * Detect the best matching strategy based on sample results
 */
function detectMatchingStrategy(results: ApiResultItem[], topic: string): string {
  if (results.length === 0) return "ItemTitleIncludes";

  const analysis = analyzeResults(results, topic);
  const total = results.slice(0, 15).length;

  logger.info(
    "RulesetGenerator",
    `Analysis: seasonEp=${analysis.seasonEpisodeCount}, date=${analysis.dateCount}, absEp=${analysis.absoluteEpisodeCount}, topicPrefix=${analysis.topicPrefixCount}, colon=${analysis.colonSeparatorCount}`
  );

  // Clear season/episode pattern wins
  if (analysis.seasonEpisodeCount >= 3 && analysis.seasonEpisodeCount > analysis.dateCount) {
    logger.info(
      "RulesetGenerator",
      `Detected strategy: SeasonAndEpisodeNumber (${analysis.seasonEpisodeCount}/${total} matches)`
    );
    return "SeasonAndEpisodeNumber";
  }

  // Clear date pattern wins
  if (analysis.dateCount >= 3 && analysis.dateCount > analysis.seasonEpisodeCount) {
    logger.info(
      "RulesetGenerator",
      `Detected strategy: ItemTitleEqualsAirdate (${analysis.dateCount}/${total} matches)`
    );
    return "ItemTitleEqualsAirdate";
  }

  // Absolute episode number pattern (daily shows like Sturm der Liebe)
  if (analysis.absoluteEpisodeCount >= 3) {
    logger.info(
      "RulesetGenerator",
      `Detected strategy: ByAbsoluteEpisodeNumber (${analysis.absoluteEpisodeCount}/${total} matches)`
    );
    return "ByAbsoluteEpisodeNumber";
  }

  // Topic prefix with colon separator suggests extractable episode titles
  // Lower threshold - if at least 20% have topic prefix and 30% have colon separator
  if (analysis.topicPrefixCount >= 3 && analysis.colonSeparatorCount >= total * 0.3) {
    logger.info(
      "RulesetGenerator",
      `Detected strategy: ItemTitleExact (topic prefix pattern, ${analysis.topicPrefixCount}/${total})`
    );
    return "ItemTitleExact";
  }

  // Default to ItemTitleIncludes - most flexible for matching
  logger.info("RulesetGenerator", "Detected strategy: ItemTitleIncludes (default fallback)");
  return "ItemTitleIncludes";
}

/**
 * Escape special regex characters in a string
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Generate regex patterns based on detected format
 */
export function generateRegexPatterns(
  results: ApiResultItem[],
  strategy: string,
  topic: string
): { episodeRegex: string; seasonRegex: string; titleRegexRules: string } {
  const escapedTopic = escapeRegex(topic);

  if (strategy === "SeasonAndEpisodeNumber") {
    // Check which pattern is used
    for (const result of results.slice(0, 5)) {
      // (S01/E01) pattern
      if (/\(S\d{1,4}\/E\d{1,4}\)/.test(result.title)) {
        return {
          episodeRegex: "(?<=E)(\\d{1,4})(?=\\))",
          seasonRegex: "(?<=S)(\\d{1,4})(?=/E)",
          titleRegexRules: "[]",
        };
      }
      // S01E01 pattern
      if (/\bS\d{1,4}E\d{1,4}\b/.test(result.title)) {
        return {
          episodeRegex: "(?<=E)(\\d{1,4})",
          seasonRegex: "(?<=S)(\\d{1,4})(?=E)",
          titleRegexRules: "[]",
        };
      }
      // Staffel X Folge Y pattern
      if (/Staffel\s*\d+.*Folge\s*\d+/i.test(result.title)) {
        return {
          episodeRegex: "Folge\\s*(\\d+)",
          seasonRegex: "Staffel\\s*(\\d+)",
          titleRegexRules: "[]",
        };
      }
    }
  }

  if (strategy === "ItemTitleEqualsAirdate") {
    // Try to detect date format
    for (const result of results.slice(0, 5)) {
      // "vom 15. Januar 2024" pattern
      if (/vom\s+\d{1,2}\.\s*\w+\s*\d{4}/.test(result.title)) {
        return {
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: JSON.stringify([
            {
              type: "regex",
              field: "title",
              pattern: `vom\\s+(\\d{1,2}\\.\\s*\\w+\\s*\\d{4})`,
            },
          ]),
        };
      }
      // "vom 15.01.2024" pattern
      if (/vom\s+\d{1,2}\.\d{1,2}\.\d{4}/.test(result.title)) {
        return {
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: JSON.stringify([
            {
              type: "regex",
              field: "title",
              pattern: `vom\\s+(\\d{1,2}\\.\\d{1,2}\\.\\d{4})`,
            },
          ]),
        };
      }
      // Standalone date "15.01.2024" pattern
      if (/\b\d{1,2}\.\d{1,2}\.\d{4}\b/.test(result.title)) {
        return {
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: JSON.stringify([
            {
              type: "regex",
              field: "title",
              pattern: `(\\d{1,2}\\.\\d{1,2}\\.\\d{4})`,
            },
          ]),
        };
      }
    }
  }

  if (strategy === "ByAbsoluteEpisodeNumber") {
    // Check which absolute episode pattern is used
    for (const result of results.slice(0, 5)) {
      if (/Episode\s*\d+/i.test(result.title)) {
        return {
          episodeRegex: "Episode\\s*(\\d+)",
          seasonRegex: "",
          titleRegexRules: "[]",
        };
      }
      if (/Folge\s*\d+/i.test(result.title)) {
        return {
          episodeRegex: "Folge\\s*(\\d+)",
          seasonRegex: "",
          titleRegexRules: "[]",
        };
      }
      if (/Teil\s*\d+/i.test(result.title)) {
        return {
          episodeRegex: "Teil\\s*(\\d+)",
          seasonRegex: "",
          titleRegexRules: "[]",
        };
      }
    }
  }

  if (strategy === "ItemTitleExact") {
    // Generate title extraction regex for "Topic: Title" or "Topic - Title" patterns
    for (const result of results.slice(0, 5)) {
      // "Topic: Title" pattern
      if (result.title.includes(":")) {
        return {
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: JSON.stringify([
            {
              type: "regex",
              field: "title",
              pattern: `^${escapedTopic}[^:]*:\\s*(.+)`,
              value: "",
            },
          ]),
        };
      }
      // "Topic - Title" pattern
      if (result.title.includes(" - ")) {
        return {
          episodeRegex: "",
          seasonRegex: "",
          titleRegexRules: JSON.stringify([
            {
              type: "regex",
              field: "title",
              pattern: `^${escapedTopic}[^-]*-\\s*(.+)`,
              value: "",
            },
          ]),
        };
      }
    }
  }

  // ItemTitleIncludes fallback. An empty titleRegexRules here makes
  // buildTitleFromRegexRules() always return "" (join of zero parts), which
  // matchesItemTitleIncludes() then treats as "no title, no match" for every
  // single item - so this strategy needs *some* extraction rule to ever
  // match anything. The ItemTitleExact branch above only generates one when
  // the title starts with the literal topic string, which real MediathekView
  // topics often don't (e.g. topic "Soko Kitzbühel Staffel 17" vs. title
  // "Soko Kitzbühel (8/15): Schöpfung" - the season suffix and episode
  // numbering break a literal prefix match even though the colon-separated
  // episode title is right there). Extract "everything after the last colon
  // or dash" instead, without anchoring on the topic text at all - simpler
  // and doesn't depend on the topic string appearing verbatim in the title.
  for (const result of results.slice(0, 5)) {
    if (result.title.includes(":")) {
      return {
        episodeRegex: "",
        seasonRegex: "",
        titleRegexRules: JSON.stringify([
          { type: "regex", field: "title", pattern: `:\\s*([^:]+)$`, value: "" },
        ]),
      };
    }
    if (result.title.includes(" - ")) {
      return {
        episodeRegex: "",
        seasonRegex: "",
        titleRegexRules: JSON.stringify([
          { type: "regex", field: "title", pattern: `-\\s*([^-]+)$`, value: "" },
        ]),
      };
    }
  }

  // No separator found either - fall back to matching the whole title
  // verbatim against each TMDB/TVDB episode name.
  return {
    episodeRegex: "",
    seasonRegex: "",
    titleRegexRules: JSON.stringify([
      { type: "regex", field: "title", pattern: `(.+)`, value: "" },
    ]),
  };
}

/**
 * Convert database model to Ruleset type
 */
function convertToRuleset(dbRuleset: {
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
}): Ruleset {
  return {
    id: parseInt(dbRuleset.id.replace(/-/g, "").slice(0, 8), 16) || 99999,
    mediaId: dbRuleset.tvdbId,
    topic: dbRuleset.topic,
    priority: 0,
    filters: dbRuleset.filters,
    titleRegexRules: dbRuleset.titleRegexRules,
    episodeRegex: dbRuleset.episodeRegex || null,
    seasonRegex: dbRuleset.seasonRegex || null,
    matchingStrategy: dbRuleset.matchingStrategy as Ruleset["matchingStrategy"],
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

/**
 * Generate a ruleset for a show if one doesn't exist
 */
export async function generateRulesetForShow(
  tvdbId: number,
  showInfo: TvdbData,
  budget?: HttpRequestBudget,
  searchContent?: ContentSearchFn
): Promise<Ruleset | null> {
  if (!Number.isSafeInteger(tvdbId) || tvdbId < 1 || showInfo.id !== tvdbId) return null;
  logger.info(
    "RulesetGenerator",
    `Attempting to generate ruleset for "${showInfo.germanName || showInfo.name}" (TVDB: ${tvdbId})`
  );

  // Check if we already have a generated ruleset for this TVDB ID
  const existingByTvdbId = await prisma.generatedRuleset.findFirst({
    where: { tvdbId },
    orderBy: [{ topic: "asc" }, { id: "asc" }],
  });

  if (existingByTvdbId) {
    logger.info(
      "RulesetGenerator",
      `Found existing ruleset for TVDB ${tvdbId}: topic="${existingByTvdbId.topic}"`
    );
    return convertToRuleset(existingByTvdbId);
  }

  if (!writesEnabled()) return null;

  // Search MediathekView for the show
  const searchQuery = showInfo.germanName || showInfo.name;
  logger.info("RulesetGenerator", `Searching MediathekView for: "${searchQuery}"`);

  const results = await searchMediathekApi(searchQuery, budget, searchContent);
  logger.info("RulesetGenerator", `MediathekView returned ${results.length} results`);

  if (results.length === 0) {
    // Try English name if German search failed
    if (showInfo.germanName && showInfo.name !== showInfo.germanName) {
      logger.info("RulesetGenerator", `Trying English name: "${showInfo.name}"`);
      const englishResults = await searchMediathekApi(showInfo.name, budget, searchContent);
      if (englishResults.length > 0) {
        return generateRulesetFromResults(tvdbId, showInfo, englishResults);
      }
    }
    logger.info("RulesetGenerator", "No results found in MediathekView");
    return null;
  }

  return generateRulesetFromResults(tvdbId, showInfo, results);
}

async function generateRulesetFromResults(
  tvdbId: number,
  showInfo: TvdbData,
  results: ApiResultItem[]
): Promise<Ruleset | null> {
  // Find the best matching topic
  const matchingTopic = findBestMatchingTopic(results, showInfo);
  if (!matchingTopic) {
    logger.info("RulesetGenerator", "Could not find matching topic");
    return null;
  }

  // The shared topic belongs to this series only in combination with its ID.
  const existingByTopic = await prisma.generatedRuleset.findUnique({
    where: { tvdbId_topic: { tvdbId, topic: matchingTopic } },
  });

  if (existingByTopic) {
    return convertToRuleset(existingByTopic);
  }

  // Detect matching strategy
  const topicResults = results.filter(
    (r) => r.topic === matchingTopic && hasSharedTopicSeriesEvidence(r, showInfo)
  );
  const strategy = detectMatchingStrategy(topicResults, matchingTopic);
  const patterns = generateRegexPatterns(topicResults, strategy, matchingTopic);

  // Create new ruleset
  assertWritesEnabled();
  logger.info(
    "RulesetGenerator",
    `Creating new ruleset: topic="${matchingTopic}", strategy="${strategy}"`
  );

  const newRuleset = await prisma.generatedRuleset
    .create({
      data: {
        topic: matchingTopic,
        tvdbId,
        showName: showInfo.name,
        germanName: showInfo.germanName,
        matchingStrategy: strategy,
        filters: '[{"attribute":"duration","type":"GreaterThan","value":"15"}]',
        episodeRegex: patterns.episodeRegex,
        seasonRegex: patterns.seasonRegex,
        titleRegexRules: patterns.titleRegexRules,
      },
    })
    .catch(async (error: unknown) => {
      // Concurrent generation may win this pair, never another series in its topic.
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "P2002"
      ) {
        const winner = await prisma.generatedRuleset.findUnique({
          where: { tvdbId_topic: { tvdbId, topic: matchingTopic } },
        });
        if (winner) return winner;
      }
      throw new Error("Rule generation failed");
    });

  logger.info("RulesetGenerator", `Created ruleset with ID: ${newRuleset.id}`);
  return convertToRuleset(newRuleset);
}

/**
 * Get all generated rulesets from the database
 */
export async function getGeneratedRulesets(): Promise<Ruleset[]> {
  const dbRulesets = await prisma.generatedRuleset.findMany();
  return dbRulesets.map(convertToRuleset);
}

/**
 * Get generated ruleset for a specific topic
 */
export async function getGeneratedRulesetByTopic(
  topic: string,
  tvdbId: number
): Promise<Ruleset | null> {
  const dbRuleset = await prisma.generatedRuleset.findUnique({
    where: { tvdbId_topic: { tvdbId, topic } },
  });
  return dbRuleset ? convertToRuleset(dbRuleset) : null;
}

/**
 * Get generated ruleset for a specific TVDB ID
 */
export async function getGeneratedRulesetByTvdbId(tvdbId: number): Promise<Ruleset | null> {
  const dbRuleset = await prisma.generatedRuleset.findFirst({
    where: { tvdbId },
    orderBy: [{ topic: "asc" }, { id: "asc" }],
  });
  return dbRuleset ? convertToRuleset(dbRuleset) : null;
}
