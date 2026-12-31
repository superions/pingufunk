import { classifyLanguageEdition, isLanguageEditionVisible } from "@/lib/language-editions";
import { DEFAULT_LANGUAGE_POLICY, type LanguagePolicy } from "@/lib/language-policy";
import { configuredSetting } from "@/lib/settings-schema";
import { isRenditionAllowed } from "@/lib/stream-url";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import type { ApiResultItem, TmdbMovieData } from "@/types";
import {
  buildExplainCandidate,
  explainLanguageRejection,
  previewReleaseTitle,
  summarizeEnrichment,
  type MatchExplainCandidate,
  type MatchExplainEnqueueBuilder,
  type StoredEnrichmentLike,
} from "./explain-common";
import { matchMovieItems } from "./movies";
import { sourceProductionYear } from "./series-programme";
import { normalizeMovieTitle, resolveMovieTitleMatch } from "./title-normalize";

export interface ExplainMovieOptions {
  /** Minimum film duration in seconds applied by `matchMovieItems`. */
  minDurationSeconds: number;
  /** Runtime tolerance in percent; defaults to the configured schema default (`10`). */
  movieTolerance?: number;
  /** Inclusive release-year tolerance in years; defaults to the configured schema default (`1`). */
  movieYearTolerance?: number;
  /** Language-edition visibility policy; defaults to `DEFAULT_LANGUAGE_POLICY`. */
  languagePolicy?: LanguagePolicy;
  /** Optional cached enrichment facts keyed by hydrated candidate object identity. */
  enrichmentByItem?: ReadonlyMap<ApiResultItem, StoredEnrichmentLike>;
  buildEnqueue?: MatchExplainEnqueueBuilder;
}

/**
 * Pure, DB-free movie candidate explanation shared by `explainMatch` and unit tests.
 * Uses `matchMovieItems` and `resolveMovieTitleMatch` as the single title-matching owners
 * so live matching and the match debugger cannot drift on broadcaster/topic prefixes or
 * year/runtime conflict attribution.
 */
export async function explainMovie(
  items: readonly ApiResultItem[],
  movie: TmdbMovieData,
  options: ExplainMovieOptions
): Promise<MatchExplainCandidate[]> {
  const languagePolicy = options.languagePolicy ?? DEFAULT_LANGUAGE_POLICY;
  const movieTolerance =
    options.movieTolerance ?? Number(configuredSetting("matching.movie.tolerancePercent", null));
  const movieYearTolerance =
    options.movieYearTolerance ?? Number(configuredSetting("matching.movie.yearTolerance", null));

  const expectedDuration = movie.runtime !== null && movie.runtime > 0 ? movie.runtime * 60 : null;
  const movieYear =
    movie.productionYear ??
    (movie.releaseDate && /^\d{4}-\d{2}-\d{2}$/.test(movie.releaseDate)
      ? Number(movie.releaseDate.slice(0, 4))
      : null);
  const knownTitles = [
    ...new Set(
      [movie.germanTitle, movie.title, ...(movie.aliases ?? [])]
        .filter((title): title is string => Boolean(title && title.trim()))
        .map(normalizeMovieTitle)
        .filter(Boolean)
    ),
  ];

  const candidates: MatchExplainCandidate[] = [];
  for (const item of items) {
    const edition = classifyLanguageEdition(item);
    const policyAllowed = isLanguageEditionVisible(edition, languagePolicy);
    const policyReason = explainLanguageRejection(edition, policyAllowed);
    const enrichmentSummary = summarizeEnrichment(
      item,
      edition,
      options.enrichmentByItem?.get(item)
    );
    const hasStream = [item.url_video, item.url_video_low, item.url_video_hd].some(
      isRenditionAllowed
    );

    if (!hasStream) {
      const reason = "Kein zulässiger MP4-/HLS-Stream vorhanden";
      candidates.push(
        buildExplainCandidate(item, enrichmentSummary, edition, policyAllowed, policyReason, {
          matching: { matched: false, detail: reason },
          verdict: "rejected",
          releaseTitle: null,
          rejectionStage: "stream",
          rejectionReason: reason,
        })
      );
      continue;
    }

    const matched = await matchMovieItems([item], movie, options.minDurationSeconds, {
      tolerancePercent: movieTolerance,
      yearTolerance: movieYearTolerance,
    });
    if (matched.length === 0 || !matched[0].identityVerified) {
      const titleMatch = resolveMovieTitleMatch(item.title, item.topic, knownTitles);
      const durationCheck = verifiedDurationCheck(
        item.duration,
        expectedDuration,
        options.minDurationSeconds,
        movieTolerance
      );
      let reason = "Titel stimmt nicht ausreichend mit Film-Metadaten überein";
      const effectiveSourceYear = titleMatch.source.year ?? sourceProductionYear(item);
      if (titleMatch.exact) {
        if (
          movieYear !== null &&
          effectiveSourceYear !== null &&
          Math.abs(effectiveSourceYear - movieYear) > movieYearTolerance
        ) {
          reason = `Erscheinungsjahr weicht ab (Quelle ${effectiveSourceYear} vs. Soll ${movieYear}, Toleranz ±${movieYearTolerance})`;
        } else if (!durationCheck.expectedVerified) {
          reason = `Laufzeit außerhalb der Toleranz (Quelle ${Math.round(item.duration / 60)} min vs. Soll ${movie.runtime ?? "unbekannt"} min, Toleranz ${movieTolerance} %)`;
        } else if (item.duration < options.minDurationSeconds) {
          reason = `Laufzeit unter Mindestdauer (Quelle ${Math.round(item.duration / 60)} min vs. Minimum ${Math.round(options.minDurationSeconds / 60)} min)`;
        } else {
          reason = "Kandidat verfehlte die Film-Identitätsprüfung";
        }
      }
      candidates.push(
        buildExplainCandidate(item, enrichmentSummary, edition, policyAllowed, policyReason, {
          matching: { matched: false, detail: reason },
          verdict: "rejected",
          releaseTitle: null,
          rejectionStage: "matching",
          rejectionReason: reason,
        })
      );
      continue;
    }

    if (!policyAllowed) {
      candidates.push(
        buildExplainCandidate(item, enrichmentSummary, edition, false, policyReason, {
          matching: { matched: true, detail: `Film-Match (${matched[0].titleMatch})` },
          verdict: "rejected",
          releaseTitle: null,
          rejectionStage: "language_policy",
          rejectionReason: policyReason,
        })
      );
      continue;
    }

    const releaseTitle = previewReleaseTitle(
      { kind: "movie", movie, item },
      { includeOriginalAudio: languagePolicy.includeOriginalAudio }
    );
    candidates.push(
      buildExplainCandidate(item, enrichmentSummary, edition, true, policyReason, {
        matching: { matched: true, detail: `Film-Match (${matched[0].titleMatch})` },
        verdict: "matched",
        releaseTitle,
        ...(options.buildEnqueue ? { enqueue: options.buildEnqueue(item, releaseTitle) } : {}),
        rejectionStage: null,
        rejectionReason: null,
      })
    );
  }

  return candidates;
}
