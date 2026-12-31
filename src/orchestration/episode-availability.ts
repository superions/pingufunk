import { buildSeasonConsistentRuntimes } from "@/matching/series-episode-match";
import type { ApiResultItem, TvdbData } from "@/types";
import type { SourceAvailabilityBadge } from "./availability-context";
import {
  evaluateCandidateForEpisode,
  matchesAvailabilityEpisode,
  parseAvailabilityCandidates,
  pickPrimaryBlockReason,
  type MatchBlockReason,
  type WantedEpisodeInput,
} from "./episode-availability-match";

export type { MatchBlockReason, WantedEpisodeInput };

const MAX_WANTED_EPISODES_PER_SERIES = 50;

export type SeriesAvailabilityStatus =
  "available" | "ad_or_ov_only" | "match_blocked" | "not_found";

export interface AvailabilityEnqueueCandidate {
  nzb: string;
  fingerprint: string;
  quality: string;
  title: string;
  channel: string;
}

export type BuildAvailabilityEnqueueFn = (
  item: ApiResultItem
) => AvailabilityEnqueueCandidate | null;

export interface WantedEpisodeAvailability {
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  airDate: string | null;
  cutoffUnmet?: boolean;
  currentQuality?: string | null;
  status: SeriesAvailabilityStatus;
  blockReason?: MatchBlockReason;
  earliestAvailableUntil: string | null;
  sources: SourceAvailabilityBadge[];
  searchHref?: string;
  matchExplainHref: string;
  enqueue?: AvailabilityEnqueueCandidate;
}

export interface SeriesAvailabilityMatchContext {
  title: string;
  aliases: readonly string[];
  ruleTopics: readonly string[];
  seasonConsistentRuntimes?: ReadonlyMap<number, number>;
  minDurationSeconds?: number;
  tolerancePercent?: number;
}

export type EpisodeBadgeBuilder = (items: ApiResultItem[]) => {
  status: "available" | "ad_or_ov_only" | "not_found";
  badges: SourceAvailabilityBadge[];
  earliestAvailableUntil: string | null;
};

/** Build a deep link into `/logs` Match-Debugger for a series, episode, or movie. */
export function buildMatchExplainHref(
  target:
    | { kind: "series"; tvdbId: number; season?: number; episode?: number }
    | { kind: "movie"; tmdbId: number }
): string {
  const params = new URLSearchParams({ tab: "match", kind: target.kind });
  if (target.kind === "series") {
    params.set("tvdbId", String(target.tvdbId));
    if (typeof target.season === "number") params.set("season", String(target.season));
    if (typeof target.episode === "number") params.set("episode", String(target.episode));
  } else {
    params.set("tmdbId", String(target.tmdbId));
  }
  return `/logs?${params.toString()}`;
}

function makeSeriesStub(tvdbId: number, matchContext: SeriesAvailabilityMatchContext): TvdbData {
  return {
    id: tvdbId,
    name: matchContext.title,
    germanName: matchContext.title,
    aliases: matchContext.aliases.map((name) => ({ name, language: "deu" })),
    episodes: [],
  };
}

/**
 * Derive per-episode availability strictly in-memory against already-loaded series candidates
 * (0 additional DB queries or external API calls), preserving ascending season/episode order
 * and retaining the newest 50 missing episodes when a long-running series exceeds the cap.
 *
 * The optional 5th `matchContext` parameter applies the real topic-ownership and runtime gates
 * (`S3.2`), classifying unmatchable catalogue hits honestly as `match_blocked` while remaining
 * backwards-compatible with 4-argument callers.
 */
export function computeSeriesEpisodeAvailability(
  tvdbId: number,
  episodes: WantedEpisodeInput[],
  candidates: ApiResultItem[],
  buildBadges: EpisodeBadgeBuilder,
  matchContext?: SeriesAvailabilityMatchContext,
  buildEnqueue?: BuildAvailabilityEnqueueFn
): WantedEpisodeAvailability[] {
  const sortedEpisodes = [...episodes]
    .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber)
    .slice(-MAX_WANTED_EPISODES_PER_SERIES);

  const parsedCandidates = parseAvailabilityCandidates(candidates);
  const tolerance = matchContext?.tolerancePercent ?? 10;
  const minDuration = matchContext?.minDurationSeconds ?? 300;
  const stubShow = matchContext ? makeSeriesStub(tvdbId, matchContext) : null;
  const effectiveSeasonRuntimes = matchContext
    ? (matchContext.seasonConsistentRuntimes ??
      buildSeasonConsistentRuntimes(
        episodes.map((ep) => ({
          seasonNumber: ep.seasonNumber,
          runtime: ep.runtimeMinutes ?? null,
        })),
        tolerance
      ))
    : new Map<number, number>();

  return sortedEpisodes.map((ep) => {
    const matchedParsed = parsedCandidates.filter((candidate) =>
      matchesAvailabilityEpisode(ep, tvdbId, candidate)
    );
    const explainHref = buildMatchExplainHref({
      kind: "series",
      tvdbId,
      season: ep.seasonNumber,
      episode: ep.episodeNumber,
    });
    const episodeQuery = matchContext?.title
      ? `${matchContext.title} ${ep.title}`.trim()
      : ep.title;
    const searchHref = `/search?type=series&q=${encodeURIComponent(episodeQuery)}`;

    const upgradeMeta = {
      ...(ep.cutoffUnmet ? { cutoffUnmet: true } : {}),
      ...(ep.currentQuality ? { currentQuality: ep.currentQuality } : {}),
    };

    const pickEnqueue = (items: ApiResultItem[]): AvailabilityEnqueueCandidate | undefined => {
      if (!buildEnqueue) return undefined;
      for (const candidateItem of items) {
        const built = buildEnqueue(candidateItem);
        if (built) return built;
      }
      return undefined;
    };

    if (!matchContext || !stubShow) {
      const matchedItems = matchedParsed.map((c) => c.item);
      const { status, badges, earliestAvailableUntil } = buildBadges(matchedItems);
      const enqueue = status !== "not_found" ? pickEnqueue(matchedItems) : undefined;
      return {
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        title: ep.title,
        airDate: ep.airDate,
        ...upgradeMeta,
        status,
        earliestAvailableUntil,
        sources: badges,
        searchHref,
        matchExplainHref: explainHref,
        ...(enqueue ? { enqueue } : {}),
      };
    }

    const matchableItems: ApiResultItem[] = [];
    const blockReasons: MatchBlockReason[] = [];
    for (const candidate of matchedParsed) {
      const check = evaluateCandidateForEpisode(
        ep,
        tvdbId,
        candidate,
        stubShow,
        matchContext.ruleTopics,
        effectiveSeasonRuntimes,
        minDuration,
        tolerance
      );
      if (check.ok) matchableItems.push(candidate.item);
      else blockReasons.push(check.reason);
    }

    if (matchableItems.length > 0) {
      const { status, badges, earliestAvailableUntil } = buildBadges(matchableItems);
      const enqueue = status !== "not_found" ? pickEnqueue(matchableItems) : undefined;
      return {
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        title: ep.title,
        airDate: ep.airDate,
        ...upgradeMeta,
        status,
        earliestAvailableUntil,
        sources: badges,
        searchHref,
        matchExplainHref: explainHref,
        ...(enqueue ? { enqueue } : {}),
      };
    }

    if (blockReasons.length > 0) {
      return {
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        title: ep.title,
        airDate: ep.airDate,
        ...upgradeMeta,
        status: "match_blocked",
        blockReason: pickPrimaryBlockReason(blockReasons),
        earliestAvailableUntil: null,
        sources: [],
        searchHref,
        matchExplainHref: explainHref,
      };
    }

    return {
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      title: ep.title,
      airDate: ep.airDate,
      ...upgradeMeta,
      status: "not_found",
      earliestAvailableUntil: null,
      sources: [],
      searchHref,
      matchExplainHref: explainHref,
    };
  });
}

function earliestIsoDate(values: ReadonlyArray<string | null>): string | null {
  let best: string | null = null;
  let bestTs = Number.POSITIVE_INFINITY;
  for (const iso of values) {
    if (!iso) continue;
    const ts = Date.parse(iso);
    if (Number.isFinite(ts) && ts < bestTs) {
      bestTs = ts;
      best = iso;
    }
  }
  return best;
}

/**
 * Derive series-level status, badges, and earliest expiry strictly from matchable episodes.
 * Unmatchable catalogue hits (`match_blocked`) only propagate from episode-level blocks so
 * unrelated series never pick up false-positive `topic_mismatch` badges when all episodes are
 * `not_found`.
 */
export function deriveSeriesAvailabilitySummary(
  episodes: readonly WantedEpisodeAvailability[],
  candidates: readonly ApiResultItem[],
  buildBadges: EpisodeBadgeBuilder
): {
  status: SeriesAvailabilityStatus;
  blockReason?: MatchBlockReason;
  sources: SourceAvailabilityBadge[];
  earliestAvailableUntil: string | null;
} {
  const matchableEpisodes = episodes.filter(
    (ep) => ep.status === "available" || ep.status === "ad_or_ov_only"
  );
  if (matchableEpisodes.length > 0) {
    const matchableUrls = new Set(
      matchableEpisodes.flatMap((ep) => ep.sources.map((badge) => badge.url)).filter(Boolean)
    );
    const matchableItems = candidates.filter((item) => {
      const url = item.url_video_hd || item.url_video || item.url_video_low || item.url_website;
      return Boolean(url && matchableUrls.has(url));
    });
    const built = buildBadges(matchableItems);
    // Take earliest expiry directly across matchable episodes so collapsed broadcaster badges
    // never drop an earlier expiration timestamp.
    const earliestAvailableUntil = earliestIsoDate([
      built.earliestAvailableUntil,
      ...matchableEpisodes.map((ep) => ep.earliestAvailableUntil),
    ]);
    return {
      status: matchableEpisodes.some((ep) => ep.status === "available")
        ? "available"
        : "ad_or_ov_only",
      sources: built.badges,
      earliestAvailableUntil,
    };
  }

  const blockedReasons = episodes
    .map((ep) => ep.blockReason)
    .filter((r): r is MatchBlockReason => Boolean(r));
  if (blockedReasons.length > 0) {
    return {
      status: "match_blocked",
      blockReason: pickPrimaryBlockReason(blockedReasons),
      sources: [],
      earliestAvailableUntil: null,
    };
  }

  return { status: "not_found", sources: [], earliestAvailableUntil: null };
}
