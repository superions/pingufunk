import { sourceEpoch } from "@/lib/content-dates";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { parseGermanDate } from "@/lib/german-date";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { shouldSkipItem } from "@/matching/mediathek-release";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/lib/ruleset-identity";
import { matchSonarrEpisodes } from "./series-episode-match";
import {
  hasMediathekProgrammeBinding,
  matchBoundSourceEpisode,
  seriesMatchMeta,
} from "./series-programme";
import {
  ensureRulesetsLoaded,
  getAllTopics,
  getOrGenerateRulesetForShow,
  getRulesetsForTopic,
  getRulesetsForTopicAndTvdbId,
} from "@/matching/rulesets";
import { getBaseSeriesMetadata } from "@/metadata";
import {
  findEpisodeByAirDate,
  findEpisodeBySeasonAndNumber,
  type ApiResultItem,
  type Filter,
  type MatchedEpisodeInfo,
  type MatchType,
  type Ruleset,
  type TitleRegexRule,
  type TitleRegexRuleType,
  type TvdbData,
  type TvdbEpisode,
} from "@/types";

function getFieldValue(item: ApiResultItem, fieldName: string): string {
  switch (fieldName) {
    case "channel":
      return item.channel;
    case "topic":
      return item.topic;
    case "title":
      return item.title;
    case "description":
      return item.description;
    case "timestamp":
      return item.filmlisteTimestamp.toString();
    case "duration":
      return item.duration.toString();
    case "size":
      return item.size.toString();
    case "url_website":
      return item.url_website;
    case "url_video":
      return item.url_video;
    case "url_video_low":
      return item.url_video_low;
    case "url_video_hd":
      return item.url_video_hd;
    default:
      return "";
  }
}

function filterMatches(item: ApiResultItem, filter: Filter): boolean {
  const attributeValue = getFieldValue(item, filter.attribute);
  const filterValue = String(filter.value);
  switch (filter.type) {
    case "ExactMatch" as MatchType:
      return attributeValue.toLowerCase() === filterValue.toLowerCase();
    case "Contains" as MatchType:
      return attributeValue.toLowerCase().includes(filterValue.toLowerCase());
    case "Regex" as MatchType:
      try {
        return new RegExp(filterValue).test(attributeValue);
      } catch {
        return false;
      }
    case "GreaterThan" as MatchType: {
      const attrNum = parseFloat(attributeValue);
      const filterNum = parseFloat(filterValue);
      return !isNaN(attrNum) && !isNaN(filterNum) && attrNum > filterNum * 60;
    }
    case "LessThan" as MatchType: {
      const attrNum = parseFloat(attributeValue);
      const filterNum = parseFloat(filterValue);
      return !isNaN(attrNum) && !isNaN(filterNum) && attrNum < filterNum * 60;
    }
    default:
      return false;
  }
}

function extractValueUsingRegex(item: ApiResultItem, pattern: string | null): string | null {
  if (!pattern) return null;
  const fieldValue = getFieldValue(item, "title");
  if (!fieldValue) return null;
  try {
    const match = fieldValue.match(pattern);
    return match && match.length > 1 ? match[1] : null;
  } catch {
    return null;
  }
}

function buildTitleFromRegexRules(item: ApiResultItem, rulesJson: string): string | null {
  let rules: TitleRegexRule[];
  try {
    rules = JSON.parse(rulesJson);
  } catch {
    return null;
  }
  const parts: string[] = [];
  for (const rule of rules) {
    if (rule.type === ("static" as TitleRegexRuleType)) {
      if (rule.value) parts.push(rule.value);
    } else if (rule.type === ("regex" as TitleRegexRuleType)) {
      if (!rule.field || !rule.pattern) continue;
      const fieldValue = getFieldValue(item, rule.field);
      if (!fieldValue) continue;
      try {
        const match = fieldValue.match(rule.pattern);
        if (match) parts.push(match.length > 1 ? match[1] : match[0]);
      } catch {
        /* Invalid regex rule is ignored safely. */
      }
    }
  }
  return parts.length > 0 ? parts.join("") : null;
}

function normalizeForComparison(str: string): string {
  return str
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshteinDistance(a: string, b: string): number {
  const matrix: number[][] = [];
  for (let i = 0; i <= b.length; i++) matrix[i] = [i];
  for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= b.length; i++) {
    for (let j = 1; j <= a.length; j++) {
      matrix[i][j] =
        b.charAt(i - 1) === a.charAt(j - 1)
          ? matrix[i - 1][j - 1]
          : Math.min(matrix[i - 1][j - 1] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j] + 1);
    }
  }
  return matrix[b.length][a.length];
}

function calculateSimilarity(str1: string, str2: string): number {
  const s1 = normalizeForComparison(str1);
  const s2 = normalizeForComparison(str2);
  if (s1 === s2) return 1.0;
  if (!s1 || !s2) return 0.0;
  const maxLen = Math.max(s1.length, s2.length);
  return (maxLen - levenshteinDistance(s1, s2)) / maxLen;
}

function matchEpisodeByTitle(
  extractedTitle: string,
  episodes: TvdbEpisode[],
  strategy: "fuzzy" | "strict",
  threshold: number
): TvdbEpisode | null {
  const normalizedExtracted = normalizeForComparison(extractedTitle);
  if (!normalizedExtracted) return null;
  if (strategy === "strict") {
    return episodes.find((ep) => normalizeForComparison(ep.name) === normalizedExtracted) ?? null;
  }
  let bestMatch: TvdbEpisode | null = null;
  let bestScore = 0;
  let tied = false;
  for (const ep of episodes) {
    const score = calculateSimilarity(extractedTitle, ep.name);
    if (score >= threshold) {
      if (score > bestScore) {
        bestScore = score;
        bestMatch = ep;
        tied = false;
      } else if (score === bestScore) {
        tied = true;
      }
    }
  }
  return tied ? null : bestMatch;
}

function matchItemAgainstRuleset(
  item: ApiResultItem,
  ruleset: Ruleset,
  tvdbData: TvdbData,
  strategy: "fuzzy" | "strict",
  threshold: number
): TvdbEpisode | null {
  let filters: Filter[] = [];
  try {
    const parsed = JSON.parse(ruleset.filters);
    if (Array.isArray(parsed)) filters = parsed as Filter[];
  } catch {
    return null;
  }
  if (!filters.every((filter) => filterMatches(item, filter))) return null;
  if (isSharedSeriesTopic(item.topic) && !hasSharedTopicSeriesEvidence(item, tvdbData)) return null;

  switch (ruleset.matchingStrategy) {
    case "SeasonAndEpisodeNumber": {
      const seasonStr = extractValueUsingRegex(item, ruleset.seasonRegex);
      const episodeStr = extractValueUsingRegex(item, ruleset.episodeRegex);
      if (seasonStr && episodeStr) {
        const s = parseInt(seasonStr, 10);
        const e = parseInt(episodeStr, 10);
        if (!isNaN(s) && !isNaN(e)) {
          return findEpisodeBySeasonAndNumber(tvdbData, s, e) ?? null;
        }
      }
      return null;
    }
    case "ItemTitleExact":
    case "ItemTitleIncludes":
    case "ItemTitleEqualsAirdate": {
      const extracted = buildTitleFromRegexRules(item, ruleset.titleRegexRules) || item.title;
      if (ruleset.matchingStrategy === "ItemTitleEqualsAirdate") {
        const parsed = parseGermanDate(extracted);
        if (parsed) return findEpisodeByAirDate(tvdbData, parsed) ?? null;
        const epoch = sourceEpoch(item);
        return epoch !== null && epoch !== undefined
          ? (findEpisodeByAirDate(tvdbData, new Date(epoch * 1000)) ?? null)
          : null;
      }
      return matchEpisodeByTitle(extracted, tvdbData.episodes, strategy, threshold);
    }
    default: {
      const seasonStr = extractValueUsingRegex(item, ruleset.seasonRegex);
      const episodeStr = extractValueUsingRegex(item, ruleset.episodeRegex);
      if (seasonStr && episodeStr) {
        const s = parseInt(seasonStr, 10);
        const e = parseInt(episodeStr, 10);
        if (!isNaN(s) && !isNaN(e)) {
          const found = findEpisodeBySeasonAndNumber(tvdbData, s, e);
          if (found) return found;
        }
      }
      const extracted = buildTitleFromRegexRules(item, ruleset.titleRegexRules) || item.title;
      const byTitle = matchEpisodeByTitle(extracted, tvdbData.episodes, strategy, threshold);
      if (byTitle) return byTitle;
      const epoch = sourceEpoch(item);
      return epoch !== null && epoch !== undefined
        ? (findEpisodeByAirDate(tvdbData, new Date(epoch * 1000)) ?? null)
        : null;
    }
  }
}

/**
 * Linear 3-stage series classifier:
 *   Stage 1: Explicit Programme / YouTube Binding
 *   Stage 2: Canonical Episode Match against src/metadata/
 *   Stage 3: Rulesets (only for candidates not claimed by Stage 1 or 2)
 * Unclaimed items remain available for Stage 4 neutral raw candidate handling.
 */
export async function applyRulesetFilters(
  items: ApiResultItem[],
  tvdbData?: TvdbData,
  hlsEnabled = true,
  filterTvdbId: number | null = null,
  budget?: HttpRequestBudget
): Promise<{ matchedEpisodes: MatchedEpisodeInfo[]; unmatchedItems: ApiResultItem[] }> {
  await ensureRulesetsLoaded(budget);
  const minDuration = await getMinDurationSeconds();
  const strategy = configuredSetting("matching.strategy", await getSetting("matching.strategy")) as
    "fuzzy" | "strict";
  const threshold = Number(
    configuredSetting("matching.threshold", await getSetting("matching.threshold"))
  );
  const tolerance = Number(
    configuredSetting(
      "matching.sonarr.tolerancePercent",
      await getSetting("matching.sonarr.tolerancePercent")
    )
  );

  const matchedEpisodes: MatchedEpisodeInfo[] = [];
  const claimedItems = new Set<ApiResultItem>();
  const tvdbCache = new Map<number, TvdbData | null>();
  if (tvdbData) tvdbCache.set(tvdbData.id, tvdbData);

  // Stage 1 & Stage 2 when target show metadata is provided directly
  if (tvdbData) {
    const boundAndCanonical = matchSonarrEpisodes(
      tvdbData,
      items,
      minDuration,
      tolerance,
      DEFAULT_LANGUAGE_POLICY,
      hlsEnabled,
      true
    );
    for (const match of boundAndCanonical) {
      matchedEpisodes.push(match);
      claimedItems.add(match.item);
    }
    // Registered programme bindings that failed verification must NOT leak into rulesets!
    for (const item of items) {
      if (hasMediathekProgrammeBinding(item, tvdbData)) claimedItems.add(item);
    }
  }

  // Stage 3: Rulesets for remaining unclaimed items
  const availableTopics = new Set(getAllTopics().map((t) => t.toLowerCase()));
  const unmatchedItems: ApiResultItem[] = [];

  for (const item of items) {
    if (claimedItems.has(item)) continue;
    if (shouldSkipItem(item, minDuration, hlsEnabled)) continue;

    if (item.sourceRef) {
      const targetId =
        item.sourceRef.programme.kind === "series" ? item.sourceRef.programme.targetId : null;
      if (targetId && (filterTvdbId === null || targetId === filterTvdbId)) {
        let show = tvdbCache.get(targetId);
        if (show === undefined) {
          show = await getBaseSeriesMetadata(targetId, budget);
          tvdbCache.set(targetId, show);
        }
        if (show) {
          const bound = matchBoundSourceEpisode(item, show, minDuration, tolerance);
          if (bound) {
            matchedEpisodes.push(bound);
            claimedItems.add(item);
            continue;
          }
        }
      }
      unmatchedItems.push(item);
      continue;
    }

    let rulesets: Ruleset[] = [];
    if (filterTvdbId !== null) {
      rulesets = getRulesetsForTopicAndTvdbId(item.topic, filterTvdbId);
      if (rulesets.length === 0 && tvdbData && availableTopics.size >= 0) {
        const generated = await getOrGenerateRulesetForShow(tvdbData.id, tvdbData, budget);
        if (generated && generated.topic.toLowerCase() === item.topic.toLowerCase()) {
          rulesets = [generated];
        }
      }
    } else if (availableTopics.has(item.topic.toLowerCase())) {
      rulesets = getRulesetsForTopic(item.topic);
    }

    let matchedByRule = false;
    for (const ruleset of rulesets) {
      let show = tvdbCache.get(ruleset.mediaId);
      if (show === undefined) {
        show = await getBaseSeriesMetadata(ruleset.mediaId, budget);
        tvdbCache.set(ruleset.mediaId, show);
      }
      if (!show) continue;
      if (hasMediathekProgrammeBinding(item, show)) {
        const bound = matchBoundSourceEpisode(item, show, minDuration, tolerance);
        if (bound) {
          matchedEpisodes.push(bound);
          matchedByRule = true;
        }
        break;
      }
      const episode = matchItemAgainstRuleset(item, ruleset, show, strategy, threshold);
      if (episode) {
        const coord = `${episode.seasonNumber}:${episode.episodeNumber}`;
        if (show.sonarrBlockedCoordinates?.includes(coord)) continue;
        matchedEpisodes.push({
          episode,
          item,
          showName: show.germanName || show.name,
          releaseShowName: show.sonarrReleaseName,
          matchedTitle: item.title,
          tvdbId: show.id,
          ...seriesMatchMeta(show),
        });
        matchedByRule = true;
        break;
      }
    }

    if (!matchedByRule) {
      unmatchedItems.push(item);
    }
  }

  return { matchedEpisodes, unmatchedItems };
}

// ---------- Stage 4: Neutral Raw Candidates & Search Context Helpers ----------
