import { matchedEpisodeScope } from "@/lib/episode-scope";
import { isSharedSeriesTopic } from "@/lib/ruleset-identity";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { parseEpisodeFromTitle } from "@/matching/release-title";
import type {
  ApiResultItem,
  MatchedEpisodeInfo,
  TvdbData,
  TvdbEpisode,
  TvSearchContext,
} from "@/types";

export function tvSearchContextKey(context: TvSearchContext): string {
  return JSON.stringify([context.query, context.tvdbId, context.season, context.episode]);
}

export function hasEpisodeCoordinates(context: TvSearchContext): boolean {
  return !!context.season || !!context.episode;
}

export function parseNumericCoordinate(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function getDailyDateKey(context: TvSearchContext): string | null | undefined {
  if (!context.episode?.includes("/")) return undefined;
  if (!context.season || !/^\d{4}$/.test(context.season)) return null;
  const match = context.episode.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (!match) return null;
  const year = Number(context.season);
  const month = Number(match[1]);
  const day = Number(match[2]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return null;
  return `${context.season}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function getAiredDateKey(aired: Date | null): string | null {
  if (!aired) return null;
  const date = new Date(aired);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function matchesTvdbEpisode(
  episode: TvdbEpisode,
  context: TvSearchContext,
  hasExplicitAbsoluteNumbers = false
): boolean {
  const dailyDate = getDailyDateKey(context);
  if (dailyDate !== undefined) {
    return dailyDate !== null && getAiredDateKey(episode.aired) === dailyDate;
  }
  const seasonText = context.season?.trim() || null;
  const episodeText = context.episode?.trim() || null;
  const season = parseNumericCoordinate(seasonText);
  const episodeNumber = parseNumericCoordinate(episodeText);
  if (seasonText && season === null) return false;
  if (episodeText && episodeNumber === null) return false;
  // Episode-only queries (`ep=42` without `season`, standard for Sonarr anime absolute search)
  // prefer persisted `absoluteNumber` metadata when present.
  if (season === null && episodeNumber !== null && hasExplicitAbsoluteNumbers) {
    return episode.absoluteNumber === episodeNumber;
  }
  if (season !== null) {
    const isAiredYear =
      episodeText === null &&
      /^\d{4}$/.test(seasonText ?? "") &&
      season >= 1900 &&
      season <= 2100 &&
      getAiredDateKey(episode.aired)?.startsWith(`${season}-`);
    if (episode.seasonNumber !== season && !isAiredYear) return false;
  }
  return episodeNumber === null || episode.episodeNumber === episodeNumber;
}

function matchesSourceCoordinates(item: ApiResultItem, context: TvSearchContext): boolean {
  const dailyDate = getDailyDateKey(context);
  if (dailyDate !== undefined) return false;
  const seasonText = context.season?.trim() || null;
  const episodeText = context.episode?.trim() || null;
  const season = parseNumericCoordinate(seasonText);
  const episodeNumber = parseNumericCoordinate(episodeText);
  if (seasonText && season === null) return false;
  if (episodeText && episodeNumber === null) return false;
  const parsed = parseEpisodeFromTitle(item.title);
  if (season !== null && parsed.season !== season) return false;
  if (episodeNumber !== null && !parsed.episodes.includes(episodeNumber)) return false;
  return true;
}

export function matchesGenericSearchContext(
  item: ApiResultItem,
  context: TvSearchContext
): boolean {
  if (context.tvdbId !== null) return false;
  return !hasEpisodeCoordinates(context) || matchesSourceCoordinates(item, context);
}

/**
 * Missing source coordinates permit a neutral candidate, never request-coordinate adoption.
 * Topic ownership stays strict: a distinct non-shared show topic (e.g. `ZDFinfo Doku` or
 * `Die Nordreportage`) never leaks into another series solely because its title starts with the
 * series name.
 */
export function matchesUnknownTvCandidate(
  item: ApiResultItem,
  context: TvSearchContext,
  show?: TvdbData,
  ruleTopics: readonly string[] = []
): boolean {
  if (getDailyDateKey(context) !== undefined) return false;
  const parsed = parseEpisodeFromTitle(item.title);
  if (parsed.episodes.length > 0) return false;
  const names = show
    ? [show.name, show.germanName, ...show.aliases.map((alias) => alias.name), ...ruleTopics]
    : [context.query, ...ruleTopics];
  const norm = (value: string) =>
    value.normalize("NFKC").toLocaleLowerCase("de-DE").replace(/\s+/g, " ").trim();
  const topic = norm(item.topic);
  const allowTitlePrefixFallback = topic === "" || isSharedSeriesTopic(item.topic);
  const title = norm(item.title);
  return names
    .filter((name): name is string => !!name)
    .some((name) => {
      const goal = norm(name);
      if (goal.length < 3) return false;
      if (!allowTitlePrefixFallback && topic === goal) return true;
      if (!allowTitlePrefixFallback) return false;
      return (
        title === goal || (title.startsWith(goal) && /^[\s:(\-–]/.test(title.slice(goal.length)))
      );
    });
}

/**
 * Filter neutral (unmatched) TV candidates against requested coordinate metadata so
 * season/episode searches do not return unrelated years or short clips/interviews/extras
 * while preserving genuine mistitled full-length episodes for interactive selection.
 */
export function matchesNeutralCoordinatePlausibility(
  item: ApiResultItem,
  context: TvSearchContext,
  desiredEpisodes: readonly TvdbEpisode[] | null,
  minDurationSeconds: number,
  tolerancePercent: number
): boolean {
  if (!hasEpisodeCoordinates(context)) return true;

  // Reject candidates whose title explicitly declares a contradicting parenthesized or trailing
  // 4-digit year (e.g. "Des anderen Last (2023)" during a season=1985 search), allowing year-1
  // production years while leaving mid-title numbers like "Das Jahr 1984" untouched.
  const titleYears = [
    ...item.title.matchAll(/(?:\(\s*(19\d{2}|20\d{2})\s*\)|(?:^|\s)(19\d{2}|20\d{2})\s*$)/g),
  ].map((m) => Number(m[1] ?? m[2]));
  if (titleYears.length > 0) {
    const allowedYears = new Set<number>();
    const seasonText = context.season?.trim() || null;
    const seasonNum = parseNumericCoordinate(seasonText);
    if (
      seasonNum !== null &&
      /^\d{4}$/.test(seasonText ?? "") &&
      seasonNum >= 1900 &&
      seasonNum <= 2100
    ) {
      allowedYears.add(seasonNum);
      allowedYears.add(seasonNum - 1);
    }
    for (const ep of desiredEpisodes ?? []) {
      const key = getAiredDateKey(ep.aired);
      if (!key) continue;
      const year = Number(key.slice(0, 4));
      if (Number.isInteger(year)) {
        allowedYears.add(year);
        allowedYears.add(year - 1);
      }
    }
    if (allowedYears.size > 0 && !titleYears.some((year) => allowedYears.has(year))) {
      return false;
    }
  }

  // When every desired episode has a positive known runtime, exclude clips/interviews/extras
  // far outside episode length while leaving generous room (>= 20%) for slightly longer/shorter cuts.
  if (
    desiredEpisodes &&
    desiredEpisodes.length > 0 &&
    desiredEpisodes.every(
      (ep) => ep.runtime !== null && Number.isFinite(ep.runtime) && ep.runtime > 0
    )
  ) {
    const neutralTolerance = Math.max(tolerancePercent, 20);
    const plausible = desiredEpisodes.some(
      (ep) =>
        verifiedDurationCheck(item.duration, ep.runtime! * 60, minDurationSeconds, neutralTolerance)
          .accepted
    );
    if (!plausible) return false;
  }

  return true;
}

export function getDesiredEpisodes(
  tvdbData: TvdbData,
  context: TvSearchContext
): TvdbEpisode[] | null {
  if (!hasEpisodeCoordinates(context)) return null;
  const hasExplicitAbsoluteNumbers = tvdbData.episodes.some(
    (ep) => typeof ep.absoluteNumber === "number" && ep.absoluteNumber > 0
  );
  const direct = tvdbData.episodes.filter((episode) =>
    matchesTvdbEpisode(episode, context, hasExplicitAbsoluteNumbers)
  );
  if (direct.length > 0) return direct;

  // Anime fallback: when Sonarr searches `season=1&ep=<abs>` or `ep=<abs>` on an anime series
  // with persisted absolute numbers across seasons, resolve via `absoluteNumber`.
  const seasonNum = parseNumericCoordinate(context.season?.trim() || null);
  const episodeNum = parseNumericCoordinate(context.episode?.trim() || null);
  if (
    episodeNum !== null &&
    hasExplicitAbsoluteNumbers &&
    (seasonNum === null || (tvdbData.seriesType === "anime" && seasonNum === 1))
  ) {
    return tvdbData.episodes.filter((ep) => ep.absoluteNumber === episodeNum);
  }
  return direct;
}

export function applyDesiredEpisodeFilter(
  matched: MatchedEpisodeInfo[],
  tvdbData: TvdbData | null,
  context: TvSearchContext
): MatchedEpisodeInfo[] {
  if (!hasEpisodeCoordinates(context)) return matched;
  if (!tvdbData) {
    return matched.filter((entry) =>
      matchedEpisodeScope(entry).some((ep) => matchesTvdbEpisode(ep, context))
    );
  }
  const desired = getDesiredEpisodes(tvdbData, context);
  if (desired === null) return matched;
  const desiredSet = new Set(desired.map((ep) => `${ep.seasonNumber}:${ep.episodeNumber}`));
  return matched.filter((entry) =>
    matchedEpisodeScope(entry).some((ep) =>
      desiredSet.has(`${ep.seasonNumber}:${ep.episodeNumber}`)
    )
  );
}
