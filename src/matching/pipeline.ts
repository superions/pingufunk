/**
 * Pillar 4 — Unified linear, broadcaster-agnostic matching pipeline.
 *
 * Series precedence (each candidate classified at most once):
 *   1. Explicit programme / YouTube binding
 *   2. Canonical episode match against src/metadata/ (incl. generalized (1/6) multi-part)
 *   3. Rulesets
 *   4. Neutral raw candidates
 */
export {
  parseMultiPartNotation,
  movieSourceTitle,
  normalizeMovieTitle,
  resolveMovieTitleMatch,
} from "./title-normalize";

export { matchMovieItems, type MovieMatchResult } from "./movies";

export {
  sonarrDurationCheck,
  revalidateMediathekProgramme,
  validateMediathekProgrammeAdmission,
  matchSonarrEpisodes,
  applyRulesetFilters,
  tvSearchContextKey,
  hasEpisodeCoordinates,
  parseNumericCoordinate,
  getDailyDateKey,
  matchesGenericSearchContext,
  matchesUnknownTvCandidate,
  matchesNeutralCoordinatePlausibility,
  getDesiredEpisodes,
  applyDesiredEpisodeFilter,
} from "./series";
