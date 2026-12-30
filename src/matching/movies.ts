import { isRenditionAllowed } from "@/lib/stream-url";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import type { ApiResultItem, TmdbMovieData } from "@/types";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { sourceProductionYear } from "./series-programme";
import { normalizeMovieTitle, resolveMovieTitleMatch } from "./title-normalize";

export interface MovieMatchResult {
  item: ApiResultItem;
  score: number;
  titleMatch: "exact" | "fuzzy" | "partial";
  durationDiff: number;
  /** Only this flag permits canonical naming/IDs, not the retrieval score. */
  identityVerified?: boolean;
  /** Explicit conflict preventing ID-based movie searches from leaking remakes/wrong-runtime hits as generic RSS. */
  conflictReason?: "year_conflict" | "runtime_outside_tolerance";
}

export interface MovieMatchTolerances {
  /** Override `matching.movie.tolerancePercent` without reading Prisma settings. */
  tolerancePercent?: number;
  /** Override `matching.movie.yearTolerance` without reading Prisma settings. */
  yearTolerance?: number;
}

/**
 * Rank plausible film candidates against canonical metadata from src/metadata/.
 * Preserves remake year + runtime tolerances without hidden title-word blacklists
 * (minimum duration and runtime tolerance suffice; Radarr owns final import filtering).
 */
export async function matchMovieItems(
  items: ApiResultItem[],
  movieData: TmdbMovieData,
  minDurationSeconds: number,
  tolerances?: MovieMatchTolerances
): Promise<MovieMatchResult[]> {
  const tolerance =
    tolerances?.tolerancePercent !== undefined
      ? tolerances.tolerancePercent
      : Number(
          configuredSetting(
            "matching.movie.tolerancePercent",
            await getSetting("matching.movie.tolerancePercent")
          )
        );
  const yearTolerance =
    tolerances?.yearTolerance !== undefined
      ? tolerances.yearTolerance
      : Number(
          configuredSetting(
            "matching.movie.yearTolerance",
            await getSetting("matching.movie.yearTolerance")
          )
        );
  const names = [movieData.title, movieData.germanTitle, ...(movieData.aliases ?? [])]
    .filter(Boolean)
    .map(normalizeMovieTitle)
    .filter(Boolean);
  const rawYear =
    movieData.productionYear !== null &&
    movieData.productionYear !== undefined &&
    Number.isSafeInteger(movieData.productionYear) &&
    movieData.productionYear >= 1800
      ? movieData.productionYear
      : movieData.releaseDate && /^\d{4}-\d{2}-\d{2}$/.test(movieData.releaseDate)
        ? Number(movieData.releaseDate.slice(0, 4))
        : null;
  const year =
    rawYear !== null && Number.isSafeInteger(rawYear) && rawYear >= 1800 ? rawYear : null;
  const expected =
    movieData.runtime !== null && movieData.runtime > 0 ? movieData.runtime * 60 : null;
  const results: MovieMatchResult[] = [];

  for (const item of items) {
    if (
      item.sourceRef &&
      (item.sourceRef.programme.kind !== "movie" ||
        item.sourceRef.programme.targetId !== movieData.tmdbId)
    )
      continue;
    if (!Number.isFinite(item.duration) || item.duration <= 0) {
      recordDecision("runtime", "runtime_invalid", "missing");
      continue;
    }
    if (
      !item.sourceRef &&
      ![item.url_video, item.url_video_low, item.url_video_hd].some(isRenditionAllowed)
    ) {
      recordDecision("rendition", "rendition_unavailable", "unavailable");
      continue;
    }
    const { source, exact, plausible } = resolveMovieTitleMatch(item.title, item.topic, names);
    if (!plausible) {
      recordDecision("identity", "alias_conflict", "conflicting");
      continue;
    }
    // Use explicit item.productionYear / description year ("Fernsehfilm ... YYYY") when (YYYY) is absent from title.
    const effectiveSourceYear = source.year ?? sourceProductionYear(item);
    const duration = verifiedDurationCheck(item.duration, expected, minDurationSeconds, tolerance);
    const qualifiedShortFilm =
      exact &&
      year !== null &&
      effectiveSourceYear !== null &&
      Math.abs(effectiveSourceYear - year) <= yearTolerance &&
      duration.expectedVerified;
    if (item.duration < minDurationSeconds && !qualifiedShortFilm) {
      recordDecision("runtime", "minimum_duration", "conflicting");
      continue;
    }
    const yearConflict =
      effectiveSourceYear !== null &&
      year !== null &&
      Math.abs(effectiveSourceYear - year) > yearTolerance;
    const runtimeConflict = expected !== null && !duration.expectedVerified;

    // Non-exact (partial) candidates must stay consistent with known runtime and release year
    // so short clips, reviews, or wrong-year releases never leak into ID-based movie searches.
    if (!exact && runtimeConflict) {
      recordDecision("runtime", "runtime_outside_tolerance", "conflicting");
      continue;
    }
    if (!exact && yearConflict) {
      recordDecision("identity", "year_conflict", "conflicting");
      continue;
    }
    const identityVerified = exact && duration.expectedVerified && year !== null && !yearConflict;
    const conflictReason = yearConflict
      ? "year_conflict"
      : runtimeConflict
        ? "runtime_outside_tolerance"
        : undefined;
    recordDecision(
      "runtime",
      expected === null
        ? "runtime_missing"
        : duration.expectedVerified
          ? "runtime_verified"
          : "runtime_outside_tolerance",
      expected === null ? "missing" : duration.expectedVerified ? "proven" : "conflicting"
    );
    recordDecision(
      "identity",
      identityVerified
        ? "identity_verified"
        : yearConflict
          ? "year_conflict"
          : !exact
            ? "alias_conflict"
            : "identity_missing",
      identityVerified ? "proven" : yearConflict ? "conflicting" : "missing"
    );
    results.push({
      item,
      score: exact ? 80 : 40,
      titleMatch: exact ? "exact" : "partial",
      durationDiff: expected === null ? 0 : Math.abs(item.duration - expected) / 60,
      identityVerified,
      ...(conflictReason ? { conflictReason } : {}),
    });
  }
  return results.sort((a, b) => b.score - a.score);
}
