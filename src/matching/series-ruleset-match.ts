import { parseGermanDate, resolveFallbackAirDate } from "@/lib/german-date";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/lib/ruleset-identity";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { getRulesetsForTopicAndTvdbId } from "@/matching/rulesets";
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
import {
  buildTitleFromRegexRules,
  filterMatches,
  resolveRulesetAbsoluteEpisode,
  resolveRulesetSeasonAndEpisode,
} from "./ruleset-eval";
import { buildSeasonConsistentRuntimes, normalizePositiveRuntime } from "./series-episode-match";
import { seriesMatchMeta } from "./series-programme";
import { matchRulesetEpisodeByTitle } from "./title-normalize";

/**
 * Resolve an episode by absolute number, preferring persisted TVDB/Sonarr `absoluteNumber`
 * metadata (`R2.3`/`R2.4b`) and falling back to 1-based sorted regular order ONLY when the
 * series carries no persisted `absoluteNumber` fields at all.
 */
function findEpisodeByAbsoluteNumber(
  tvdbData: TvdbData,
  absoluteNumber: number
): TvdbEpisode | null {
  if (!Number.isInteger(absoluteNumber) || absoluteNumber <= 0) return null;
  const explicit = tvdbData.episodes.find(
    (ep) =>
      typeof ep.absoluteNumber === "number" &&
      ep.absoluteNumber > 0 &&
      ep.absoluteNumber === absoluteNumber
  );
  if (explicit) return explicit;
  const hasExplicitAbsoluteNumbers = tvdbData.episodes.some(
    (ep) => typeof ep.absoluteNumber === "number" && ep.absoluteNumber > 0
  );
  if (hasExplicitAbsoluteNumbers) return null;
  const ordered = tvdbData.episodes
    .filter((ep) => ep.seasonNumber > 0 && ep.episodeNumber > 0)
    .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
  return ordered[absoluteNumber - 1] ?? null;
}

function isCoordinateRulesetStrategy(strategy: string): boolean {
  return strategy === "SeasonAndEpisodeNumber" || strategy === "ByAbsoluteEpisodeNumber";
}

function getEffectiveRulesetEpisodeRuntime(
  episode: TvdbEpisode,
  ruleset: Ruleset,
  show: TvdbData,
  tolerance: number,
  seasonRuntimeCache: Map<number, Map<number, number>>
): number | null {
  const ownRuntime = normalizePositiveRuntime(episode.runtime);
  if (ownRuntime !== null) return ownRuntime;
  if (!isCoordinateRulesetStrategy(ruleset.matchingStrategy) || episode.seasonNumber <= 0) {
    return null;
  }
  let bySeason = seasonRuntimeCache.get(show.id);
  if (!bySeason) {
    const blocked = new Set(show.sonarrBlockedCoordinates ?? []);
    const activeEpisodes = show.episodes.filter(
      (ep) => !blocked.has(`${ep.seasonNumber}:${ep.episodeNumber}`)
    );
    bySeason = buildSeasonConsistentRuntimes(activeEpisodes, tolerance);
    seasonRuntimeCache.set(show.id, bySeason);
  }
  return bySeason.get(episode.seasonNumber) ?? null;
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
      const { season, episode } = resolveRulesetSeasonAndEpisode(item, ruleset);
      if (season !== null && episode !== null) {
        return findEpisodeBySeasonAndNumber(tvdbData, season, episode) ?? null;
      }
      return null;
    }
    case "ByAbsoluteEpisodeNumber": {
      const abs = resolveRulesetAbsoluteEpisode(item, ruleset);
      return abs !== null ? findEpisodeByAbsoluteNumber(tvdbData, abs) : null;
    }
    case "ItemTitleExact": {
      const extracted = buildTitleFromRegexRules(item, ruleset.titleRegexRules) || item.title;
      return matchRulesetEpisodeByTitle(extracted, tvdbData.episodes, "strict", threshold, "exact");
    }
    case "ItemTitleIncludes": {
      const extracted = buildTitleFromRegexRules(item, ruleset.titleRegexRules) || item.title;
      return matchRulesetEpisodeByTitle(
        extracted,
        tvdbData.episodes,
        strategy,
        threshold,
        "includes"
      );
    }
    case "ItemTitleEqualsAirdate": {
      const extracted = buildTitleFromRegexRules(item, ruleset.titleRegexRules) || item.title;
      const parsed = parseGermanDate(extracted);
      if (parsed) return findEpisodeByAirDate(tvdbData, parsed) ?? null;
      // Prefer explicit `contentDates.providerDay`/`broadcastAt` over `filmlisteTimestamp`.
      const fallbackDate = resolveFallbackAirDate(item, true);
      return fallbackDate ? (findEpisodeByAirDate(tvdbData, fallbackDate) ?? null) : null;
    }
    default: {
      const { season, episode } = resolveRulesetSeasonAndEpisode(item, ruleset);
      if (season !== null && episode !== null) {
        const found = findEpisodeBySeasonAndNumber(tvdbData, season, episode);
        if (found) return found;
      }
      const extracted = buildTitleFromRegexRules(item, ruleset.titleRegexRules) || item.title;
      const byTitle = matchRulesetEpisodeByTitle(extracted, tvdbData.episodes, strategy, threshold);
      if (byTitle) return byTitle;
      const fallbackDate = resolveFallbackAirDate(item, true);
      return fallbackDate ? (findEpisodeByAirDate(tvdbData, fallbackDate) ?? null) : null;
    }
  }
}

export type RulesetAttemptOutcome =
  | { kind: "matched"; match: MatchedEpisodeInfo }
  | { kind: "runtime_rejected"; episode: TvdbEpisode; expectedMinutes: number }
  | { kind: "none" };

/**
 * Evaluate one ruleset against one item/show including the Stage-3 runtime guard
 * (prevents rulesets from bypassing Stage-2 duration verification, e.g. 88m film -> 44m episode,
 * while permitting verified short episodes whose known positive runtime matches the item).
 */
export function evaluateSingleRulesetForShow(
  item: ApiResultItem,
  ruleset: Ruleset,
  show: TvdbData,
  minDuration: number,
  tolerance: number,
  strategy: "fuzzy" | "strict",
  threshold: number,
  seasonRuntimeCache: Map<number, Map<number, number>> = new Map()
): RulesetAttemptOutcome {
  const episode = matchItemAgainstRuleset(item, ruleset, show, strategy, threshold);
  if (!episode) return { kind: "none" };
  if (show.sonarrBlockedCoordinates?.includes(`${episode.seasonNumber}:${episode.episodeNumber}`)) {
    return { kind: "none" };
  }
  const effectiveRuntime = getEffectiveRulesetEpisodeRuntime(
    episode,
    ruleset,
    show,
    tolerance,
    seasonRuntimeCache
  );
  if (effectiveRuntime !== null) {
    if (
      !verifiedDurationCheck(item.duration, effectiveRuntime * 60, minDuration, tolerance).accepted
    ) {
      return { kind: "runtime_rejected", episode, expectedMinutes: effectiveRuntime };
    }
  } else if (minDuration > 0 && item.duration < minDuration) {
    return { kind: "none" };
  }
  return {
    kind: "matched",
    match: {
      episode,
      item,
      showName: show.germanName || show.name,
      releaseShowName: show.sonarrReleaseName,
      matchedTitle: item.title,
      tvdbId: show.id,
      ...seriesMatchMeta(show),
    },
  };
}

/**
 * Pure read-only Stage-3 ruleset evaluation for one item against one series (0 DB writes, no
 * auto-generation). Shared by `explain-series.ts` so the Match-Debugger matches live Stage-3
 * runtime enforcement verbatim.
 */
export function evaluateSeriesRulesetsReadOnly(
  item: ApiResultItem,
  show: TvdbData,
  minDuration: number,
  tolerance: number,
  strategy: "fuzzy" | "strict",
  threshold: number,
  seasonRuntimeCache = new Map<number, Map<number, number>>()
): {
  matched: MatchedEpisodeInfo | null;
  runtimeRejected: { episode: TvdbEpisode; expectedMinutes: number } | null;
} {
  let runtimeRejected: { episode: TvdbEpisode; expectedMinutes: number } | null = null;
  for (const ruleset of getRulesetsForTopicAndTvdbId(item.topic, show.id)) {
    const outcome = evaluateSingleRulesetForShow(
      item,
      ruleset,
      show,
      minDuration,
      tolerance,
      strategy,
      threshold,
      seasonRuntimeCache
    );
    if (outcome.kind === "matched") return { matched: outcome.match, runtimeRejected: null };
    if (outcome.kind === "runtime_rejected") {
      runtimeRejected ??= { episode: outcome.episode, expectedMinutes: outcome.expectedMinutes };
    }
  }
  return { matched: null, runtimeRejected };
}
