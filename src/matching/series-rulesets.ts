import { sourceEpoch } from "@/lib/content-dates";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { formatBerlinCalendarDate, parseGermanDate } from "@/lib/german-date";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { shouldSkipItem } from "@/lib/stream-url";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/lib/ruleset-identity";
import type { ContentSearchFn } from "@/types/provider";
import { parseEpisodeFromTitle } from "./release-title";
import {
  buildSeasonConsistentRuntimes,
  buildShowConcreteTitleIndex,
  candidateContradictsOtherShowEpisode,
  matchSonarrEpisodes,
  normalizePositiveRuntime,
  type ShowConcreteTitleIndex,
} from "./series-episode-match";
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
  resolveRulesetTvdbId,
} from "@/matching/rulesets";
import { getBaseSeriesMetadata } from "@/metadata";
import { buildTitleFromRegexRules, extractValueUsingRegex, filterMatches } from "./ruleset-eval";
import { matchRulesetEpisodeByTitle, normalizeTopicKey } from "./title-normalize";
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
  const explicitMatches = tvdbData.episodes.filter(
    (ep) => ep.absoluteEpisodeNumber === absoluteNumber
  );
  if (explicitMatches.length === 1) return explicitMatches[0];
  if (explicitMatches.length > 1) return null;
  // When Sonarr supplies explicit absolute numbering for this series, fail closed on
  // missing numbers instead of guessing a wrong episode by positional offset.
  if (
    tvdbData.episodes.some(
      (ep) => typeof ep.absoluteEpisodeNumber === "number" && ep.absoluteEpisodeNumber > 0
    )
  ) {
    return null;
  }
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

type RulesetAttemptOutcome =
  | { kind: "matched"; match: MatchedEpisodeInfo }
  | { kind: "runtime_rejected"; episode: TvdbEpisode; expectedMinutes: number }
  | { kind: "none" };

/**
 * Evaluate one ruleset against one item/show including the Stage-3 runtime guard
 * (prevents rulesets from bypassing Stage-2 duration verification, e.g. 88m film -> 44m episode).
 */
function tryMatchRulesetForShow(
  item: ApiResultItem,
  ruleset: Ruleset,
  show: TvdbData,
  minDuration: number,
  tolerance: number,
  strategy: "fuzzy" | "strict",
  threshold: number,
  seasonRuntimeCache: Map<number, Map<number, number>>,
  concreteTitleIndexCache: Map<number, ShowConcreteTitleIndex>
): RulesetAttemptOutcome {
  const episode = matchItemAgainstRuleset(item, ruleset, show, strategy, threshold);
  if (!episode) return { kind: "none" };
  if (show.sonarrBlockedCoordinates?.includes(`${episode.seasonNumber}:${episode.episodeNumber}`)) {
    return { kind: "none" };
  }
  if (isCoordinateRulesetStrategy(ruleset.matchingStrategy)) {
    let showTitleIndex = concreteTitleIndexCache.get(show.id);
    if (!showTitleIndex) {
      showTitleIndex = buildShowConcreteTitleIndex(show, [ruleset.topic]);
      concreteTitleIndexCache.set(show.id, showTitleIndex);
    }
    const parsedTitle = parseEpisodeFromTitle(item.title).episodeName;
    if (candidateContradictsOtherShowEpisode(parsedTitle, episode, showTitleIndex)) {
      return { kind: "none" };
    }
  }
  const effectiveRuntime = getEffectiveRulesetEpisodeRuntime(
    episode,
    ruleset,
    show,
    tolerance,
    seasonRuntimeCache
  );
  if (
    effectiveRuntime !== null &&
    !verifiedDurationCheck(item.duration, effectiveRuntime * 60, minDuration, tolerance).accepted
  ) {
    return { kind: "runtime_rejected", episode, expectedMinutes: effectiveRuntime };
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
  seasonRuntimeCache = new Map<number, Map<number, number>>(),
  concreteTitleIndexCache = new Map<number, ShowConcreteTitleIndex>()
): {
  matched: MatchedEpisodeInfo | null;
  runtimeRejected: { episode: TvdbEpisode; expectedMinutes: number } | null;
} {
  let runtimeRejected: { episode: TvdbEpisode; expectedMinutes: number } | null = null;
  for (const ruleset of getRulesetsForTopicAndTvdbId(item.topic, show.id)) {
    const outcome = tryMatchRulesetForShow(
      item,
      ruleset,
      show,
      minDuration,
      tolerance,
      strategy,
      threshold,
      seasonRuntimeCache,
      concreteTitleIndexCache
    );
    if (outcome.kind === "matched") return { matched: outcome.match, runtimeRejected: null };
    if (outcome.kind === "runtime_rejected") {
      runtimeRejected ??= { episode: outcome.episode, expectedMinutes: outcome.expectedMinutes };
    }
  }
  return { matched: null, runtimeRejected };
}

function airDateFromItemEpoch(item: ApiResultItem): Date | null {
  const epoch = sourceEpoch(item.contentDates?.broadcastAt) ?? sourceEpoch(item.filmlisteTimestamp);
  return epoch !== undefined
    ? parseGermanDate(formatBerlinCalendarDate(new Date(epoch * 1000)))
    : null;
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
        const fallbackDate = airDateFromItemEpoch(item);
        return fallbackDate ? (findEpisodeByAirDate(tvdbData, fallbackDate) ?? null) : null;
      }
      return matchRulesetEpisodeByTitle(
        extracted,
        tvdbData.episodes,
        strategy,
        threshold,
        ruleset.matchingStrategy === "ItemTitleExact" ? "exact" : "includes"
      );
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
      const byTitle = matchRulesetEpisodeByTitle(
        extracted,
        tvdbData.episodes,
        strategy,
        threshold,
        "includes"
      );
      if (byTitle) return byTitle;
      const fallbackDate = airDateFromItemEpoch(item);
      return fallbackDate ? (findEpisodeByAirDate(tvdbData, fallbackDate) ?? null) : null;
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
  filterTvdbId: number | null = null,
  budget?: HttpRequestBudget,
  ruleTopics: readonly string[] = [],
  searchContent?: ContentSearchFn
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
  const seasonRuntimeCache = new Map<number, Map<number, number>>();
  const concreteTitleIndexCache = new Map<number, ShowConcreteTitleIndex>();
  if (tvdbData) tvdbCache.set(tvdbData.id, tvdbData);

  // Stage 1 & Stage 2 when target show metadata is provided directly
  if (tvdbData) {
    const boundAndCanonical = matchSonarrEpisodes(
      tvdbData,
      items,
      minDuration,
      tolerance,
      DEFAULT_LANGUAGE_POLICY,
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
  const availableTopics = new Set(getAllTopics().map(normalizeTopicKey));
  const unmatchedItems: ApiResultItem[] = [];
  let generatedRulesetChecked = false;
  let generatedRulesetForShow: Ruleset | null = null;

  for (const item of items) {
    if (claimedItems.has(item) || claimedSourceKeys.has(sourceMetadataKey(item))) continue;
    if (shouldSkipItem(item, minDuration)) continue;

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
            budget,
            searchContent
          );
        }
        if (
          generatedRulesetForShow &&
          normalizeTopicKey(generatedRulesetForShow.topic) === normalizeTopicKey(item.topic)
        ) {
          rulesets = [generatedRulesetForShow];
        }
      }
    } else if (availableTopics.has(normalizeTopicKey(item.topic))) {
      rulesets = getRulesetsForTopic(item.topic);
    }

    let matchedByRule = false;
    for (const ruleset of rulesets) {
      const tvdbId = resolveRulesetTvdbId(ruleset);
      if (!tvdbId) continue;
      let show = tvdbCache.get(tvdbId);
      if (show === undefined) {
        show = await getBaseSeriesMetadata(tvdbId, budget);
        tvdbCache.set(tvdbId, show);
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
      const outcome = tryMatchRulesetForShow(
        item,
        ruleset,
        show,
        minDuration,
        tolerance,
        strategy,
        threshold,
        seasonRuntimeCache,
        concreteTitleIndexCache
      );
      if (outcome.kind === "matched") {
        matchedEpisodes.push(outcome.match);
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
