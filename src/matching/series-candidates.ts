import { matchedEpisodeScope } from "@/lib/episode-scope";
import { isSharedSeriesTopic } from "@/lib/ruleset-identity";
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

function matchesTvdbEpisode(episode: TvdbEpisode, context: TvSearchContext): boolean {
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

/** Missing source coordinates permit a neutral candidate, never request-coordinate adoption. */
export function matchesUnknownTvCandidate(
  item: ApiResultItem,
  context: TvSearchContext,
  show?: TvdbData
): boolean {
  if (getDailyDateKey(context) !== undefined) return false;
  const parsed = parseEpisodeFromTitle(item.title);
  if (parsed.episodes.length > 0) return false;
  const names = show
    ? [show.name, show.germanName, ...show.aliases.map((alias) => alias.name)]
    : [context.query];
  const norm = (value: string) =>
    value.normalize("NFKC").toLocaleLowerCase("de-DE").replace(/\s+/g, " ").trim();
  return names
    .filter((name): name is string => !!name)
    .some((name) => {
      const goal = norm(name);
      const title = norm(item.title);
      return (
        goal.length >= 3 &&
        ((!isSharedSeriesTopic(item.topic) && norm(item.topic) === goal) ||
          title === goal ||
          (title.startsWith(goal) && /^[\s:(\-–]/.test(title.slice(goal.length))))
      );
    });
}

export function getDesiredEpisodes(
  tvdbData: TvdbData,
  context: TvSearchContext
): TvdbEpisode[] | null {
  if (!hasEpisodeCoordinates(context)) return null;
  return tvdbData.episodes.filter((episode) => matchesTvdbEpisode(episode, context));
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
