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
import { buildTitleFromRegexRules, extractValueUsingRegex, filterMatches } from "./ruleset-eval";
import {
  findEpisodeByAirDate,
  findEpisodeBySeasonAndNumber,
  type ApiResultItem,
  type Filter,
  type MatchedEpisodeInfo,
  type Ruleset,
  type TvdbData,
  type TvdbEpisode,
} from "@/types";

function findEpisodeByAbsoluteNumber(
  tvdbData: TvdbData,
  absoluteNumber: number
): TvdbEpisode | null {
  if (!Number.isInteger(absoluteNumber) || absoluteNumber <= 0) return null;
  const ordered = tvdbData.episodes
    .filter((ep) => ep.seasonNumber > 0 && ep.episodeNumber > 0)
    .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
  return ordered[absoluteNumber - 1] ?? null;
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
    case "ByAbsoluteEpisodeNumber": {
      const episodeStr = extractValueUsingRegex(item, ruleset.episodeRegex);
      if (episodeStr) {
        const abs = parseInt(episodeStr, 10);
        if (!isNaN(abs)) {
          return findEpisodeByAbsoluteNumber(tvdbData, abs);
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
        const epoch = sourceEpoch(item.filmlisteTimestamp);
        return epoch !== undefined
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

function sourceMetadataKey(item: ApiResultItem): string {
  return JSON.stringify({ ...item, url_video: "", url_video_low: "", url_video_hd: "" });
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
  budget?: HttpRequestBudget,
  ruleTopics: readonly string[] = []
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
  const claimedSourceKeys = new Set<string>();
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
      true,
      ruleTopics
    );
    for (const match of boundAndCanonical) {
      matchedEpisodes.push(match);
      // matchSonarrEpisodes clones rows while stripping ineligible URLs; track source metadata
      // key so claimed candidates never leak back into Stage 3 rulesets or unmatchedItems.
      claimedItems.add(match.item);
      claimedSourceKeys.add(sourceMetadataKey(match.item));
    }
    // Registered programme bindings that failed verification must NOT leak into rulesets!
    for (const item of items) {
      if (hasMediathekProgrammeBinding(item, tvdbData)) {
        claimedItems.add(item);
        claimedSourceKeys.add(sourceMetadataKey(item));
      }
    }
  }

  // Stage 3: Rulesets for remaining unclaimed items
  const availableTopics = new Set(getAllTopics().map((t) => t.toLowerCase()));
  const unmatchedItems: ApiResultItem[] = [];
  let generatedRulesetChecked = false;
  let generatedRulesetForShow: Ruleset | null = null;

  for (const item of items) {
    if (claimedItems.has(item) || claimedSourceKeys.has(sourceMetadataKey(item))) continue;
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
      if (rulesets.length === 0 && tvdbData) {
        if (!generatedRulesetChecked) {
          generatedRulesetChecked = true;
          generatedRulesetForShow = await getOrGenerateRulesetForShow(
            tvdbData.id,
            tvdbData,
            budget
          );
        }
        if (
          generatedRulesetForShow &&
          generatedRulesetForShow.topic.toLowerCase() === item.topic.toLowerCase()
        ) {
          rulesets = [generatedRulesetForShow];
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
