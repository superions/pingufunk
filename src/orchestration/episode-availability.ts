import { formatBerlinCalendarDate } from "@/lib/german-date";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { normalizeCatalogueText } from "@/catalogue/types";
import { parseEpisodeFromTitle } from "@/matching/release-title";
import {
  buildSeasonConsistentRuntimes,
  normalizePositiveRuntime,
} from "@/matching/series-episode-match";
import { hasSeriesTopicOwnership } from "@/matching/series-programme";
import { parseMultiPartNotation } from "@/matching/title-normalize";
import type { ApiResultItem, TvdbData } from "@/types";
import type { SourceAvailabilityBadge } from "./availability-context";

const MAX_WANTED_EPISODES_PER_SERIES = 50;

export type MatchBlockReason = "topic_mismatch" | "runtime_mismatch" | "runtime_missing";
export type SeriesAvailabilityStatus =
  "available" | "ad_or_ov_only" | "match_blocked" | "not_found";

export interface WantedEpisodeInput {
  seasonNumber: number;
  episodeNumber: number;
  absoluteEpisodeNumber?: number | null;
  title: string;
  airDate: string | null;
  runtimeMinutes?: number | null;
}

export interface WantedEpisodeAvailability {
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  airDate: string | null;
  status: SeriesAvailabilityStatus;
  blockReason?: MatchBlockReason;
  earliestAvailableUntil: string | null;
  sources: SourceAvailabilityBadge[];
  matchExplainHref: string;
}

export interface SeriesAvailabilityMatchContext {
  title: string;
  aliases: readonly string[];
  ruleTopics: readonly string[];
  seriesType?: "standard" | "daily" | "anime";
  hasExplicitAbsoluteNumbers?: boolean;
  duplicateAbsoluteNumbers?: ReadonlySet<number>;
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

function isoDateFromEpochSeconds(epochSec: number | undefined): string | null {
  if (typeof epochSec !== "number" || !Number.isFinite(epochSec) || epochSec <= 0) return null;
  const d = new Date(epochSec * 1000);
  return Number.isFinite(d.getTime()) ? formatBerlinCalendarDate(d) : null;
}

function titleContainsAirDate(title: string, airDate: string): boolean {
  if (title.includes(airDate)) return true;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(airDate);
  if (!match) return false;
  const [, yyyy, mm, dd] = match;
  return title.includes(`${dd}.${mm}.${yyyy}`);
}

function isPlaceholderTitle(normalizedTitle: string): boolean {
  return /^(?:folge|episode|teil|part)\s*\d+$/.test(normalizedTitle);
}

interface ParsedCandidate {
  item: ApiResultItem;
  parsed: ReturnType<typeof parseEpisodeFromTitle>;
  normalizedTitle: string;
  normalizedEpisodeName: string;
  candidateDate: string | null;
}

function isConcreteTitleMatch(ep: WantedEpisodeInput, candidate: ParsedCandidate): boolean {
  const normEpTitle = normalizeCatalogueText(ep.title);
  if (normEpTitle.length < 5 || isPlaceholderTitle(normEpTitle)) return false;
  return (
    candidate.normalizedTitle.includes(normEpTitle) ||
    candidate.normalizedEpisodeName.includes(normEpTitle)
  );
}

function matchesEpisode(
  ep: WantedEpisodeInput,
  tvdbId: number,
  candidate: ParsedCandidate,
  seriesType: "standard" | "daily" | "anime" | undefined,
  hasExplicitAbsoluteNumbers: boolean,
  duplicateAbsoluteNumbers: ReadonlySet<number>
): boolean {
  const { item, parsed, normalizedTitle, normalizedEpisodeName, candidateDate } = candidate;

  // 1. Exact YouTube programme coordinates take authoritative precedence.
  if (item.sourceRef?.programme.kind === "series") {
    if (item.sourceRef.programme.targetId !== tvdbId) return false;
    return (
      item.sourceRef.programme.season === ep.seasonNumber &&
      item.sourceRef.programme.episode === ep.episodeNumber
    );
  }

  // 2. Explicit SxxEyy / Staffel X Folge Y coordinates parsed from catalogue title.
  if (parsed.season !== null && parsed.episodes.length > 0) {
    return parsed.season === ep.seasonNumber && parsed.episodes.includes(ep.episodeNumber);
  }

  // 3. Episode-only coordinate (e.g. "Folge 1" or anime "Folge 42"):
  const normEpTitle = normalizeCatalogueText(ep.title);
  if (parsed.season === null && parsed.episodes.length > 0) {
    if (seriesType === "anime") {
      const hasFraction =
        parseMultiPartNotation(item.title) !== null || /\(\s*\d+\s*\/\s*\d+\s*\)/.test(item.title);
      if (!hasFraction && parsed.episodes.length === 1) {
        const targetAbs = parsed.episodes[0]!;
        if (
          targetAbs > 0 &&
          !duplicateAbsoluteNumbers.has(targetAbs) &&
          typeof ep.absoluteEpisodeNumber === "number" &&
          ep.absoluteEpisodeNumber > 0 &&
          ep.absoluteEpisodeNumber === targetAbs
        ) {
          return true;
        }
      }
      // Mirror Stage 2c fail-closed contract: when explicit Sonarr absolute numbering or a
      // fraction/multi-part marker (`(1/12)`) is present, never fall back to S01E{n}.
      if (hasExplicitAbsoluteNumbers || hasFraction) {
        return false;
      }
    }
    if (ep.seasonNumber === 1 && parsed.episodes.includes(ep.episodeNumber)) {
      return true;
    }
    if (
      normEpTitle.length >= 5 &&
      !isPlaceholderTitle(normEpTitle) &&
      normalizedEpisodeName.includes(normEpTitle)
    ) {
      return true;
    }
    return false;
  }

  // 4. Airdate match for dated/daily shows.
  if (ep.airDate) {
    if (
      item.contentDates?.providerDay === ep.airDate ||
      candidateDate === ep.airDate ||
      titleContainsAirDate(item.title, ep.airDate)
    ) {
      return true;
    }
  }

  // 5. Non-placeholder episode title substring fallback when no conflicting S/E exists.
  if (
    normEpTitle.length >= 5 &&
    !isPlaceholderTitle(normEpTitle) &&
    normalizedTitle.includes(normEpTitle)
  ) {
    return true;
  }

  return false;
}

function evaluateCandidateForEpisode(
  ep: WantedEpisodeInput,
  tvdbId: number,
  candidate: ParsedCandidate,
  stubShow: TvdbData,
  ruleTopics: readonly string[],
  seasonRuntimes: ReadonlyMap<number, number>,
  minDuration: number,
  tolerance: number
): { ok: true } | { ok: false; reason: MatchBlockReason } {
  const { item } = candidate;
  const isBoundYoutube =
    item.sourceRef?.programme.kind === "series" && item.sourceRef.programme.targetId === tvdbId;

  // Topic ownership gate mirrors matchSonarrEpisodes (exact/alias/rule topic or verified ARTE shared topic).
  if (!isBoundYoutube && !hasSeriesTopicOwnership(item, stubShow, ruleTopics)) {
    return { ok: false, reason: "topic_mismatch" };
  }

  const ownRuntime = normalizePositiveRuntime(ep.runtimeMinutes);
  const inferredRuntime =
    ownRuntime === null && ep.seasonNumber > 0
      ? (seasonRuntimes.get(ep.seasonNumber) ?? null)
      : null;
  const concreteTitle = isConcreteTitleMatch(ep, candidate);

  if (ownRuntime !== null) {
    if (!verifiedDurationCheck(item.duration, ownRuntime * 60, minDuration, tolerance).accepted) {
      return { ok: false, reason: "runtime_mismatch" };
    }
    return { ok: true };
  }

  if (inferredRuntime !== null) {
    if (item.duration < minDuration) {
      return { ok: false, reason: "runtime_mismatch" };
    }
    if (
      !concreteTitle &&
      !isBoundYoutube &&
      !verifiedDurationCheck(item.duration, inferredRuntime * 60, minDuration, tolerance).accepted
    ) {
      return { ok: false, reason: "runtime_mismatch" };
    }
    return { ok: true };
  }

  if (!isBoundYoutube && !concreteTitle) {
    return { ok: false, reason: "runtime_missing" };
  }
  if (item.duration < minDuration) {
    return { ok: false, reason: "runtime_mismatch" };
  }
  return { ok: true };
}

function pickPrimaryBlockReason(reasons: readonly MatchBlockReason[]): MatchBlockReason {
  if (reasons.includes("runtime_mismatch")) return "runtime_mismatch";
  if (reasons.includes("runtime_missing")) return "runtime_missing";
  return "topic_mismatch";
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
  matchContext?: SeriesAvailabilityMatchContext
): WantedEpisodeAvailability[] {
  const sortedEpisodes = [...episodes]
    .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber)
    .slice(-MAX_WANTED_EPISODES_PER_SERIES);

  const parsedCandidates: ParsedCandidate[] = candidates.map((item) => {
    const parsed = parseEpisodeFromTitle(item.title);
    const candidateDate =
      item.contentDates?.providerDay ??
      isoDateFromEpochSeconds(item.contentDates?.broadcastAt) ??
      isoDateFromEpochSeconds(item.filmlisteTimestamp);
    return {
      item,
      parsed,
      normalizedTitle: normalizeCatalogueText(item.title),
      normalizedEpisodeName: normalizeCatalogueText(parsed.episodeName),
      candidateDate,
    };
  });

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

  const seriesType = matchContext?.seriesType;
  const seenAbsolute = new Set<number>();
  const duplicateAbsoluteNumbers = new Set<number>(matchContext?.duplicateAbsoluteNumbers ?? []);
  let hasExplicitAbsoluteNumbers = matchContext?.hasExplicitAbsoluteNumbers ?? false;
  for (const ep of episodes) {
    if (typeof ep.absoluteEpisodeNumber === "number" && ep.absoluteEpisodeNumber > 0) {
      hasExplicitAbsoluteNumbers = true;
      if (seenAbsolute.has(ep.absoluteEpisodeNumber)) {
        duplicateAbsoluteNumbers.add(ep.absoluteEpisodeNumber);
      } else {
        seenAbsolute.add(ep.absoluteEpisodeNumber);
      }
    }
  }

  return sortedEpisodes.map((ep) => {
    const matchedParsed = parsedCandidates.filter((candidate) =>
      matchesEpisode(
        ep,
        tvdbId,
        candidate,
        seriesType,
        hasExplicitAbsoluteNumbers,
        duplicateAbsoluteNumbers
      )
    );
    const explainHref = buildMatchExplainHref({
      kind: "series",
      tvdbId,
      season: ep.seasonNumber,
      episode: ep.episodeNumber,
    });

    if (!matchContext || !stubShow) {
      const { status, badges, earliestAvailableUntil } = buildBadges(
        matchedParsed.map((c) => c.item)
      );
      return {
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        title: ep.title,
        airDate: ep.airDate,
        status,
        earliestAvailableUntil,
        sources: badges,
        matchExplainHref: explainHref,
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
      return {
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        title: ep.title,
        airDate: ep.airDate,
        status,
        earliestAvailableUntil,
        sources: badges,
        matchExplainHref: explainHref,
      };
    }

    if (blockReasons.length > 0) {
      return {
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        title: ep.title,
        airDate: ep.airDate,
        status: "match_blocked",
        blockReason: pickPrimaryBlockReason(blockReasons),
        earliestAvailableUntil: null,
        sources: [],
        matchExplainHref: explainHref,
      };
    }

    return {
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      title: ep.title,
      airDate: ep.airDate,
      status: "not_found",
      earliestAvailableUntil: null,
      sources: [],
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
