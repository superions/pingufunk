import { HttpRequestBudget } from "@/lib/fetch-retry";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { isRenditionAllowed, shouldSkipItem } from "@/lib/stream-url";
import type { ContentSearchFn } from "@/types/provider";
import { matchSonarrEpisodes } from "./series-episode-match";
import { hasMediathekProgrammeBinding, matchBoundSourceEpisode } from "./series-programme";
import {
  evaluateSeriesRulesetsReadOnly,
  evaluateSingleRulesetForShow,
} from "./series-ruleset-match";
import {
  ensureRulesetsLoaded,
  getAllTopics,
  getOrGenerateRulesetForShow,
  getRulesetsForTopic,
  getRulesetsForTopicAndTvdbId,
} from "@/matching/rulesets";
import { getBaseSeriesMetadata } from "@/metadata";
import { normalizeMatchText } from "./title-normalize";
import type { ApiResultItem, MatchedEpisodeInfo, Ruleset, TvdbData } from "@/types";

export { evaluateSeriesRulesetsReadOnly, evaluateSingleRulesetForShow };

function sourceMetadataKey(item: ApiResultItem): string {
  return JSON.stringify({ ...item, url_video: "", url_video_low: "", url_video_hd: "" });
}

function hasUsableRenditionAndDuration(item: ApiResultItem): boolean {
  return (
    Number.isFinite(item.duration) &&
    item.duration > 0 &&
    [item.url_video, item.url_video_low, item.url_video_hd].some(isRenditionAllowed)
  );
}

/**
 * Linear 3-stage series classifier:
 *   Stage 1: Explicit Programme / YouTube Binding
 *   Stage 2: Canonical Episode Match against src/metadata/
 *   Stage 3: Rulesets (only for candidates not claimed by Stage 1 or 2)
 * Unclaimed items meeting `minDuration` remain available for Stage 4 neutral raw candidate handling.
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
  const availableTopics = new Set(getAllTopics().map((t) => normalizeMatchText(t)));
  const unmatchedItems: ApiResultItem[] = [];
  let generatedRulesetChecked = false;
  let generatedRulesetForShow: Ruleset | null = null;

  for (const item of items) {
    if (claimedItems.has(item) || claimedSourceKeys.has(sourceMetadataKey(item))) continue;
    // Do NOT pre-skip items below `minDuration` before Stage 3: short episodes with known
    // positive episode runtimes are validated inside `evaluateSingleRulesetForShow`, while
    // unmatched short clips remain gated by `shouldSkipItem` before entering `unmatchedItems`.
    if (!hasUsableRenditionAndDuration(item)) continue;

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
      if (!shouldSkipItem(item, minDuration)) unmatchedItems.push(item);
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
          normalizeMatchText(generatedRulesetForShow.topic) === normalizeMatchText(item.topic)
        ) {
          rulesets = [generatedRulesetForShow];
        }
      }
    } else if (availableTopics.has(normalizeMatchText(item.topic))) {
      rulesets = getRulesetsForTopic(item.topic);
    }

    let matchedByRule = false;
    for (const ruleset of rulesets) {
      const tvdbId = ruleset.media?.media_tvdbId ?? ruleset.mediaId;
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
      if (outcome.kind === "matched") {
        matchedEpisodes.push(outcome.match);
        matchedByRule = true;
        break;
      }
    }

    if (!matchedByRule && !shouldSkipItem(item, minDuration)) {
      unmatchedItems.push(item);
    }
  }

  return { matchedEpisodes, unmatchedItems };
}
