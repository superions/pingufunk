import { getCatalogueStore } from "@/catalogue/store";
import { catalogueEntryToApiItem } from "@/catalogue/types";
import { prisma, writeTransaction } from "@/lib/db";
import { PingufunkError } from "@/lib/errors";
import { logger } from "@/lib/logger";
import { assertWritesEnabled, writesEnabled } from "@/lib/write-gate";
import type { HttpRequestBudget } from "@/lib/fetch-retry";
import type { ApiResultItem, Ruleset, TvdbData } from "@/types";
import type { ContentSearchFn } from "@/types/provider";
import { hasSharedTopicSeriesEvidence } from "@/lib/ruleset-identity";
import {
  convertDbRulesetToRuleset,
  detectMatchingStrategy,
  findBestMatchingTopic,
  generateRegexPatterns,
} from "./ruleset-pattern-analyzer";

const DEFAULT_MIN_DURATION_MINUTES = 15;

/**
 * Default local catalogue search adapter (`matching -> catalogue` is permitted in the 4-pillar DAG,
 * avoiding any dependency on deprecated external `queryMediathekView` or upward `orchestration`).
 */
const searchLocalCatalogue: ContentSearchFn = async (queries, size = 50, options) => {
  try {
    const sortBy =
      options?.sortBy === "catalogueUpdatedAt" ||
      options?.sortBy === "timestamp" ||
      options?.sortBy === "filmlisteTimestamp"
        ? options.sortBy
        : "broadcastAt";
    const entries = await getCatalogueStore().search({
      queries,
      limit: size,
      sortBy,
      future: options?.future ?? false,
    });
    return entries.map(catalogueEntryToApiItem);
  } catch {
    return null;
  }
};

/**
 * Derive a conservative minimum duration filter (minutes) from known episode runtimes
 * (50% of median episode runtime, clamped to `1..60` min) so short series are never
 * filtered out by a hardcoded 15-minute floor.
 */
export function deriveMinimumDurationMinutes(showInfo: TvdbData): number {
  const runtimes = showInfo.episodes
    .map((ep) => ep.runtime)
    .filter((rt): rt is number => typeof rt === "number" && Number.isFinite(rt) && rt > 0)
    .sort((a, b) => a - b);
  if (runtimes.length === 0) return DEFAULT_MIN_DURATION_MINUTES;
  const median = runtimes[Math.floor(runtimes.length / 2)];
  return Math.max(1, Math.min(60, Math.floor(median * 0.5)));
}

/** Derive a fallback minimum duration filter (minutes) from catalogue items when no TVDB metadata exists. */
export function deriveMinimumDurationMinutesFromItems(items: readonly ApiResultItem[]): number {
  const durationsMin = items
    .map((item) => item.duration / 60)
    .filter((mins) => Number.isFinite(mins) && mins >= 1)
    .sort((a, b) => a - b);
  if (durationsMin.length === 0) return DEFAULT_MIN_DURATION_MINUTES;
  const median = durationsMin[Math.floor(durationsMin.length / 2)];
  return Math.max(1, Math.min(30, Math.floor(median * 0.5)));
}

async function searchMediathekApi(
  query: string,
  budget?: HttpRequestBudget,
  searchContent: ContentSearchFn = searchLocalCatalogue
): Promise<ApiResultItem[]> {
  const results = await searchContent([{ fields: ["topic"], query }], 50, {
    sortBy: "timestamp",
    future: false,
    requestBudget: budget,
  });
  if (results === null) {
    throw new PingufunkError("Search provider unavailable", {
      code: "RULESET_SEARCH_UNAVAILABLE",
      httpStatus: 503,
      retryable: true,
    });
  }
  return results;
}

/** Generate and persist a matching ruleset for a TVDB show if none exists yet. */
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

  const existingByTvdbId = await prisma.generatedRuleset.findFirst({
    where: { tvdbId },
    orderBy: [{ topic: "asc" }, { id: "asc" }],
  });
  if (existingByTvdbId) return convertDbRulesetToRuleset(existingByTvdbId);

  if (!writesEnabled()) return null;

  const searchQuery = showInfo.germanName || showInfo.name;
  const results = await searchMediathekApi(searchQuery, budget, searchContent);
  if (results.length === 0) {
    if (showInfo.germanName && showInfo.name !== showInfo.germanName) {
      const englishResults = await searchMediathekApi(showInfo.name, budget, searchContent);
      if (englishResults.length > 0) {
        return generateRulesetFromResults(tvdbId, showInfo, englishResults);
      }
    }
    return null;
  }

  return generateRulesetFromResults(tvdbId, showInfo, results);
}

async function generateRulesetFromResults(
  tvdbId: number,
  showInfo: TvdbData,
  results: ApiResultItem[]
): Promise<Ruleset | null> {
  const matchingTopic = findBestMatchingTopic(results, showInfo);
  if (!matchingTopic) return null;

  const existingByTopic = await prisma.generatedRuleset.findFirst({
    where: { tvdbId, topic: matchingTopic },
    orderBy: [{ priority: "asc" }, { id: "asc" }],
  });
  if (existingByTopic) return convertDbRulesetToRuleset(existingByTopic);

  const topicResults = results.filter(
    (r) => r.topic === matchingTopic && hasSharedTopicSeriesEvidence(r, showInfo)
  );
  const strategy = detectMatchingStrategy(topicResults, matchingTopic);
  const patterns = generateRegexPatterns(topicResults, strategy, matchingTopic);

  assertWritesEnabled();
  logger.info(
    "RulesetGenerator",
    `Creating new ruleset: topic="${matchingTopic}", strategy="${strategy}"`
  );

  const minDurationMinutes = deriveMinimumDurationMinutes(showInfo);
  const filters = JSON.stringify([
    { attribute: "duration", type: "GreaterThan", value: String(minDurationMinutes) },
  ]);

  let newRuleset;
  try {
    newRuleset = await writeTransaction(async (tx) => {
      const winner = await tx.generatedRuleset.findFirst({
        where: { tvdbId, topic: matchingTopic },
        orderBy: [{ priority: "asc" }, { id: "asc" }],
      });
      if (winner) return winner;
      return tx.generatedRuleset.create({
        data: {
          topic: matchingTopic,
          tvdbId,
          showName: showInfo.name,
          germanName: showInfo.germanName,
          matchingStrategy: strategy,
          filters,
          episodeRegex: patterns.episodeRegex,
          seasonRegex: patterns.seasonRegex,
          titleRegexRules: patterns.titleRegexRules,
        },
      });
    });
  } catch (error: unknown) {
    throw new PingufunkError("Rule generation failed", {
      code: "RULESET_GENERATION_FAILED",
      httpStatus: 500,
      cause: error,
    });
  }

  return convertDbRulesetToRuleset(newRuleset);
}

export async function getGeneratedRulesets(): Promise<Ruleset[]> {
  const dbRulesets = await prisma.generatedRuleset.findMany({
    orderBy: [{ priority: "asc" }, { updatedAt: "desc" }, { id: "asc" }],
  });
  return dbRulesets.map(convertDbRulesetToRuleset);
}

export async function getGeneratedRulesetByTvdbId(tvdbId: number): Promise<Ruleset | null> {
  const dbRuleset = await prisma.generatedRuleset.findFirst({
    where: { tvdbId },
    orderBy: [{ priority: "asc" }, { topic: "asc" }, { id: "asc" }],
  });
  return dbRuleset ? convertDbRulesetToRuleset(dbRuleset) : null;
}
