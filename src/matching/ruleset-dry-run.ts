import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import type { ApiResultItem, TvdbData, TvdbEpisode } from "@/types";
import {
  draftToRuntimeRuleset,
  evaluateRulesetDraftAgainstItem,
  type RulesetDryRunCandidate,
  type RulesetDryRunResolvedEpisode,
  type RulesetTestDraft,
} from "./ruleset-eval";
import { evaluateSingleRulesetForShow } from "./series-rulesets";

function formatResolvedEpisode(episode: TvdbEpisode): RulesetDryRunResolvedEpisode {
  return {
    seasonNumber: episode.seasonNumber,
    episodeNumber: episode.episodeNumber,
    name: episode.name,
    aired: episode.aired ? new Date(episode.aired).toISOString().slice(0, 10) : null,
    runtimeMinutes: episode.runtime ?? null,
  };
}

/**
 * Evaluate a ruleset draft against catalogue items, optionally resolving against series metadata
 * and the exact live Stage-3 runtime guard when a `TvdbData` show is available.
 */
export async function evaluateRulesetDraftBatch(
  items: readonly ApiResultItem[],
  draft: RulesetTestDraft,
  show: TvdbData | null
): Promise<{
  totalEvaluated: number;
  matchedCount: number;
  rejectedCount: number;
  seriesResolved: boolean;
  seriesName: string | null;
  candidates: RulesetDryRunCandidate[];
}> {
  if (!show) {
    const candidates = items.map((item) => evaluateRulesetDraftAgainstItem(item, draft));
    const matchedCount = candidates.filter((c) => c.matched).length;
    return {
      totalEvaluated: candidates.length,
      matchedCount,
      rejectedCount: candidates.length - matchedCount,
      seriesResolved: false,
      seriesName: null,
      candidates,
    };
  }

  const [minDuration, rawStrategy, rawThreshold, rawTolerance] = await Promise.all([
    getMinDurationSeconds(),
    getSetting("matching.strategy"),
    getSetting("matching.threshold"),
    getSetting("matching.sonarr.tolerancePercent"),
  ]);
  const strategy = configuredSetting("matching.strategy", rawStrategy) as "fuzzy" | "strict";
  const threshold = Number(configuredSetting("matching.threshold", rawThreshold));
  const tolerance = Number(configuredSetting("matching.sonarr.tolerancePercent", rawTolerance));
  const runtimeRuleset = draftToRuntimeRuleset(draft);
  const seasonRuntimeCache = new Map<number, Map<number, number>>();

  const candidates = items.map((item): RulesetDryRunCandidate => {
    const base = evaluateRulesetDraftAgainstItem(item, draft);
    if (!base.matched) {
      return { ...base, resolvedEpisode: null, runtimeRejected: false };
    }
    const outcome = evaluateSingleRulesetForShow(
      item,
      runtimeRuleset,
      show,
      minDuration,
      tolerance,
      strategy,
      threshold,
      seasonRuntimeCache
    );
    if (outcome.kind === "matched") {
      return {
        ...base,
        matched: true,
        season: outcome.match.episode.seasonNumber,
        episode: outcome.match.episode.episodeNumber,
        resolvedEpisode: formatResolvedEpisode(outcome.match.episode),
        runtimeRejected: false,
        expectedRuntimeMinutes: outcome.match.episode.runtime ?? null,
        rejectionReason: null,
      };
    }
    if (outcome.kind === "runtime_rejected") {
      return {
        ...base,
        matched: false,
        season: outcome.episode.seasonNumber,
        episode: outcome.episode.episodeNumber,
        resolvedEpisode: formatResolvedEpisode(outcome.episode),
        runtimeRejected: true,
        expectedRuntimeMinutes: outcome.expectedMinutes,
        rejectionReason: `Laufzeit-Guard abgewiesen (erwartet ~${outcome.expectedMinutes} min, Katalog ${Math.round(item.duration / 60)} min).`,
      };
    }
    return {
      ...base,
      matched: false,
      resolvedEpisode: null,
      runtimeRejected: false,
      rejectionReason: "Keine passende Ziel-Episode in den Serien-Metadaten gefunden.",
    };
  });

  const matchedCount = candidates.filter((c) => c.matched).length;
  return {
    totalEvaluated: candidates.length,
    matchedCount,
    rejectedCount: candidates.length - matchedCount,
    seriesResolved: true,
    seriesName: show.germanName || show.name,
    candidates,
  };
}
