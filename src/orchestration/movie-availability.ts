import { isRenditionAllowed } from "@/lib/stream-url";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { matchMovieItems } from "@/matching/movies";
import { normalizeMovieTitle, resolveMovieTitleMatch } from "@/matching/title-normalize";
import type { InventoryMovieSnapshot } from "@/inventory/types";
import type { ApiResultItem, TmdbMovieData } from "@/types";
import type { SourceAvailabilityBadge } from "./availability-context";
import type { EpisodeBadgeBuilder, SeriesAvailabilityStatus } from "./episode-availability";

const MAX_MOVIE_AVAILABILITY_SEARCH_TERMS = 4;

export type MovieMatchBlockReason =
  "year_conflict" | "runtime_mismatch" | "runtime_missing" | "identity_unverified";

export interface MovieAvailabilityMatchOptions {
  minDurationSeconds: number;
  tolerancePercent: number;
  yearTolerance: number;
}

export interface MovieAvailabilityEvaluation {
  status: SeriesAvailabilityStatus;
  blockReason?: MovieMatchBlockReason;
  sources: SourceAvailabilityBadge[];
  earliestAvailableUntil: string | null;
  bestItem?: ApiResultItem;
}

/** Build deduplicated movie catalogue search terms (localized, original, and alias titles, capped at 4). */
export function buildMovieAvailabilitySearchTerms(
  title: string,
  originalTitle: string | null | undefined,
  aliases: readonly string[]
): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of [title, originalTitle ?? "", ...aliases]) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLocaleLowerCase("de-DE");
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(trimmed);
    if (terms.length >= MAX_MOVIE_AVAILABILITY_SEARCH_TERMS) break;
  }
  return terms;
}

function toMovieMetadata(movie: InventoryMovieSnapshot): TmdbMovieData {
  return {
    tmdbId: movie.tmdbId,
    imdbId: movie.imdbId,
    title: movie.originalTitle || movie.title,
    germanTitle: movie.title,
    aliases: movie.aliases,
    runtime: movie.runtimeMinutes,
    productionYear: movie.year,
    releaseDate: null,
  };
}

function pickPrimaryMovieBlockReason(
  reasons: readonly MovieMatchBlockReason[]
): MovieMatchBlockReason {
  if (reasons.includes("year_conflict")) return "year_conflict";
  if (reasons.includes("runtime_mismatch")) return "runtime_mismatch";
  if (reasons.includes("runtime_missing")) return "runtime_missing";
  return "identity_unverified";
}

/**
 * Derive wanted movie availability by reusing `matchMovieItems`, `resolveMovieTitleMatch`,
 * and `verifiedDurationCheck` as shared matching primitives.
 *
 * - Only `identityVerified` candidates produce `available` / `ad_or_ov_only` badges and expiry dates.
 * - Unverified exact-title candidates (e.g. remake year conflict or wrong/missing runtime) surface
 *   honestly as `match_blocked` with a specific `blockReason` and `earliestAvailableUntil: null`.
 * - Non-exact FTS noise and unrelated sequels (e.g. "Men in Black 3" for "Men in Black") report
 *   honestly as `not_found`.
 */
export async function evaluateMovieAvailability(
  movie: InventoryMovieSnapshot,
  candidates: readonly ApiResultItem[],
  buildBadges: EpisodeBadgeBuilder,
  options: MovieAvailabilityMatchOptions
): Promise<MovieAvailabilityEvaluation> {
  // Unreleased Radarr movies (`isAvailable === false`) are skipped so no misleading matches occur.
  if (movie.isAvailable === false || candidates.length === 0) {
    return { status: "not_found", sources: [], earliestAvailableUntil: null };
  }

  const movieData = toMovieMetadata(movie);
  const matches = await matchMovieItems([...candidates], movieData, options.minDurationSeconds, {
    tolerancePercent: options.tolerancePercent,
    yearTolerance: options.yearTolerance,
  });

  const verifiedItems = matches.filter((m) => m.identityVerified === true).map((m) => m.item);
  if (verifiedItems.length > 0) {
    const built = buildBadges(verifiedItems);
    if (built.status !== "not_found") {
      return {
        status: built.status,
        sources: built.badges,
        earliestAvailableUntil: built.earliestAvailableUntil,
        bestItem: verifiedItems[0],
      };
    }
  }

  const verifiedSet = new Set(verifiedItems);
  const normalizedNames = [
    ...new Set(
      [movieData.title, movieData.germanTitle, ...(movieData.aliases ?? [])]
        .filter((name): name is string => Boolean(name && name.trim()))
        .map(normalizeMovieTitle)
        .filter(Boolean)
    ),
  ];
  const expectedDuration =
    movieData.runtime !== null && movieData.runtime > 0 ? movieData.runtime * 60 : null;
  const movieYear =
    movieData.productionYear !== null &&
    movieData.productionYear !== undefined &&
    Number.isSafeInteger(movieData.productionYear) &&
    movieData.productionYear >= 1800
      ? movieData.productionYear
      : null;

  const blockReasons: MovieMatchBlockReason[] = [];
  for (const item of candidates) {
    if (verifiedSet.has(item)) continue;
    if (
      item.sourceRef &&
      (item.sourceRef.programme.kind !== "movie" ||
        item.sourceRef.programme.targetId !== movie.tmdbId)
    ) {
      continue;
    }
    if (!Number.isFinite(item.duration) || item.duration <= 0) continue;
    if (
      !item.sourceRef &&
      ![item.url_video, item.url_video_low, item.url_video_hd].some(isRenditionAllowed)
    ) {
      continue;
    }
    // Exclude items explicitly persisted as unavailable in SourceEnrichment.
    if (buildBadges([item]).status === "not_found") continue;

    const titleMatch = resolveMovieTitleMatch(item.title, item.topic, normalizedNames);
    if (!titleMatch.exact) continue;

    if (
      movieYear !== null &&
      titleMatch.source.year !== null &&
      Math.abs(titleMatch.source.year - movieYear) > options.yearTolerance
    ) {
      blockReasons.push("year_conflict");
      continue;
    }
    const duration = verifiedDurationCheck(
      item.duration,
      expectedDuration,
      options.minDurationSeconds,
      options.tolerancePercent
    );
    const qualifiedShortFilm =
      movieYear !== null &&
      titleMatch.source.year !== null &&
      Math.abs(titleMatch.source.year - movieYear) <= options.yearTolerance &&
      duration.expectedVerified;
    if (item.duration < options.minDurationSeconds && !qualifiedShortFilm) {
      blockReasons.push("runtime_mismatch");
      continue;
    }
    if (expectedDuration === null) {
      blockReasons.push("runtime_missing");
      continue;
    }
    if (!duration.expectedVerified) {
      blockReasons.push("runtime_mismatch");
      continue;
    }
    blockReasons.push("identity_unverified");
  }

  if (blockReasons.length > 0) {
    return {
      status: "match_blocked",
      blockReason: pickPrimaryMovieBlockReason(blockReasons),
      sources: [],
      earliestAvailableUntil: null,
    };
  }

  return { status: "not_found", sources: [], earliestAvailableUntil: null };
}
