import { NextRequest, NextResponse } from "next/server";
import {
  fetchSearchResultsById,
  fetchSearchResultsByString,
  fetchSearchResultsForRssSync,
  fetchMovieSearchResults,
  fetchMovieSearchByQuery,
  fetchMovieSearchForRssSync,
  fetchMixedSearchForRssSync,
  fetchMixedSearchByQuery,
} from "@/protocol/newznab/mediathek";
import { resolveMovie, resolveSeries } from "@/metadata";
import {
  extractRssReleaseTitles,
  extractRssTotal,
  formatSearchDecisionDetail,
  getEmptyRssResult,
  getValidationRss,
  newznabErrorResponse,
  parseTvSearchContext,
  serializeRss,
  summarizeSearchTarget,
} from "@/protocol/newznab";
import { classifyCategoryScope } from "@/lib/newznab-taxonomy";
import type { TmdbMovieData, TvSearchContext } from "@/types";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { recordDecision, snapshotCurrentDecisions } from "@/lib/decision-diagnostics-runtime";
import { describeError, logger } from "@/lib/logger";
import { recordActivity } from "@/lib/activity-log";
import {
  parseMovieSearchContext,
  assertMovieSearchGoal,
  MovieSearchContextError,
} from "@/matching/movie-search-context";

export function xmlResponse(body: string, cacheControl?: string): NextResponse {
  return new NextResponse(body, {
    status: 200,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      ...(cacheControl ? { "Cache-Control": cacheControl } : {}),
    },
  });
}

function respondSearchXml(
  type: string,
  target: string,
  startedAt: number,
  body: string,
  options?: { resultCount?: number; outcome?: "ok" | "partial"; errorCode?: string }
): NextResponse {
  const resultCount = options?.resultCount ?? extractRssTotal(body);
  const detail = formatSearchDecisionDetail(snapshotCurrentDecisions());
  // Only sample release titles when real results exist so total=0 validation RSS stays out of /logs.
  const releaseSample = resultCount > 0 ? extractRssReleaseTitles(body) : undefined;
  recordActivity({
    category: "search",
    type,
    target,
    durationMs: Date.now() - startedAt,
    resultCount,
    outcome: options?.outcome ?? "ok",
    ...(options?.errorCode ? { errorCode: options.errorCode } : {}),
    ...(detail ? { detail } : {}),
    ...(releaseSample?.length ? { releaseSample } : {}),
  });
  return xmlResponse(body);
}

function recordSearchError(
  type: string,
  target: string,
  startedAt: number,
  errorCode: string | undefined
): void {
  const detail = formatSearchDecisionDetail(snapshotCurrentDecisions());
  recordActivity({
    category: "search",
    type,
    target,
    durationMs: Date.now() - startedAt,
    outcome: "error",
    errorCode,
    ...(detail ? { detail } : {}),
  });
}

async function handleMixedSearch(
  searchParams: URLSearchParams,
  limit: number,
  offset: number,
  categoryIds: string[]
): Promise<NextResponse> {
  const startedAt = Date.now();
  const target = summarizeSearchTarget(searchParams);
  const query = searchParams.get("q")?.trim() || null;
  try {
    const body = query
      ? await fetchMixedSearchByQuery(query, limit, offset, categoryIds)
      : await fetchMixedSearchForRssSync(limit, offset, categoryIds);
    const total = extractRssTotal(body);
    const responseBody =
      !query && offset === 0 && total === 0 ? getValidationRss(categoryIds) : body;
    return respondSearchXml(query ? "search.mixed" : "rss.mixed", target, startedAt, responseBody, {
      resultCount: total,
    });
  } catch (error) {
    const summary = describeError(error);
    recordDecision("request", "request_failed", "unavailable");
    logger.error("Newznab", "Mixed search failed", { provider: "mixed", ...summary });
    recordSearchError("search.mixed", target, startedAt, summary.code ?? summary.errorName);
    return newznabErrorResponse(900, "Search temporarily unavailable", 503);
  }
}

async function handleMovieSearch(
  searchParams: URLSearchParams,
  limit: number,
  offset: number,
  categoryIds: string[],
  hasMovieScope: boolean
): Promise<NextResponse> {
  const startedAt = Date.now();
  const target = summarizeSearchTarget(searchParams);
  try {
    const yearTolerance = Number(
      configuredSetting(
        "matching.movie.yearTolerance",
        await getSetting("matching.movie.yearTolerance")
      )
    );
    const context = parseMovieSearchContext(searchParams, yearTolerance);
    if (!context.query && context.tmdbId === null && context.imdbId === null) {
      const body = await fetchMovieSearchForRssSync(
        limit,
        offset,
        new HttpRequestBudget(),
        categoryIds
      );
      const total = extractRssTotal(body);
      // Emit a synthetic movie validation item strictly on empty page-0 RSS so Radarr
      // indexer setup tests succeed before Radarr's own inventory has been configured.
      const responseBody =
        offset === 0 && total === 0 && (categoryIds.length === 0 || hasMovieScope)
          ? getValidationRss(categoryIds, undefined, "movie")
          : body;
      return respondSearchXml("rss.movie", target, startedAt, responseBody, { resultCount: total });
    }
    const budget = new HttpRequestBudget();
    let movie: TmdbMovieData | null = null;
    let metadataPartial = false;
    try {
      if (context.tmdbId !== null || context.imdbId !== null)
        movie = await resolveMovie({ tmdbId: context.tmdbId, imdbId: context.imdbId }, budget);
    } catch (error) {
      logger.warn("Newznab", "Optional movie metadata lookup failed", {
        provider: "movie-metadata",
        ...describeError(error),
      });
      if (!context.query) throw new Error("Movie metadata unavailable");
      metadataPartial = true;
      budget.assertAvailable();
    }
    if (movie) assertMovieSearchGoal(context, movie, yearTolerance);
    const body = movie
      ? await fetchMovieSearchResults(movie, limit, offset, budget, categoryIds)
      : context.query
        ? await fetchMovieSearchByQuery(
            context.year === null ? context.query : `${context.query} ${context.year}`,
            limit,
            offset,
            budget,
            categoryIds
          )
        : serializeRss(getEmptyRssResult(offset));
    return respondSearchXml("movie", target, startedAt, body, {
      outcome: metadataPartial ? "partial" : "ok",
      ...(metadataPartial ? { errorCode: "movie_metadata_partial" } : {}),
    });
  } catch (error) {
    const summary = describeError(error);
    recordDecision(
      "request",
      error instanceof MovieSearchContextError ? "request_invalid" : "request_failed",
      error instanceof MovieSearchContextError ? "conflicting" : "unavailable"
    );
    logger.error("Newznab", "Movie search failed", { provider: "movie", ...summary });
    recordSearchError("movie", target, startedAt, summary.code ?? summary.errorName);
    if (error instanceof MovieSearchContextError) {
      return newznabErrorResponse(201, error.message, 200);
    }
    return newznabErrorResponse(900, "Search temporarily unavailable", 503);
  }
}

async function handleTvSearch(
  searchParams: URLSearchParams,
  t: string | null,
  limit: number,
  offset: number,
  categoryIds: string[],
  hasTvScope: boolean
): Promise<NextResponse> {
  const startedAt = Date.now();
  const target = summarizeSearchTarget(searchParams);
  const { context, error: contextError } = parseTvSearchContext(searchParams);
  if (!context) {
    return newznabErrorResponse(201, contextError ?? "Invalid TV search context", 200);
  }

  try {
    const hasSeriesId =
      context.tvdbId !== null ||
      Boolean(context.imdbId) ||
      Boolean(context.tmdbId) ||
      Boolean(context.tvMazeId) ||
      Boolean(context.tvRageId);

    // Search by TVDB ID or external Newznab series IDs (`imdbid`, `tmdbid`, `tvmazeid`, `rid`/`rageid`)
    if (hasSeriesId) {
      const requestBudget = new HttpRequestBudget(32);
      const tvdbData = await resolveSeries(
        {
          tvdbId: context.tvdbId,
          imdbId: context.imdbId,
          tmdbId: context.tmdbId,
          tvMazeId: context.tvMazeId,
          tvRageId: context.tvRageId,
        },
        requestBudget
      );
      if (!tvdbData) recordDecision("identity", "identity_missing", "missing");

      if (!tvdbData) {
        if (context.query || context.season || context.episode) {
          const fallbackResults = await fetchSearchResultsByString(
            context,
            limit,
            offset,
            requestBudget,
            categoryIds
          );
          return respondSearchXml(t ?? "tvsearch", target, startedAt, fallbackResults);
        }
        return respondSearchXml(
          t ?? "tvsearch",
          target,
          startedAt,
          serializeRss(getEmptyRssResult(offset)),
          { resultCount: 0 }
        );
      }

      const resolvedContext: TvSearchContext = { ...context, tvdbId: tvdbData.id };
      const searchResults = await fetchSearchResultsById(
        tvdbData,
        resolvedContext,
        limit,
        offset,
        requestBudget,
        categoryIds
      );
      return respondSearchXml(t ?? "tvsearch", target, startedAt, searchResults);
    }

    // RSS sync (no query or IDs) - validation item strictly ONLY on offset === 0 when empty
    if (!context.query && !context.season && !context.episode) {
      const searchResults = await fetchSearchResultsForRssSync(limit, offset, categoryIds);
      const total = extractRssTotal(searchResults);
      const responseBody =
        offset === 0 && total === 0 && (categoryIds.length === 0 || hasTvScope)
          ? getValidationRss(categoryIds)
          : searchResults;
      return respondSearchXml("rss", target, startedAt, responseBody, { resultCount: total });
    }

    // Search by query string
    const searchResults = await fetchSearchResultsByString(
      context,
      limit,
      offset,
      undefined,
      categoryIds
    );
    return respondSearchXml(t ?? "tvsearch", target, startedAt, searchResults);
  } catch (error) {
    const summary = describeError(error);
    recordDecision("request", "request_failed", "unavailable");
    logger.error("Newznab", "TV search failed", { provider: "tv", type: t, ...summary });
    recordSearchError(t ?? "tvsearch", target, startedAt, summary.code ?? summary.errorName);
    return newznabErrorResponse(900, "Search temporarily unavailable", 503);
  }
}

export async function handleNewznabSearch(
  request: NextRequest,
  limit: number,
  offset: number,
  categoryIds: string[]
): Promise<NextResponse> {
  const searchParams = request.nextUrl.searchParams;
  const t = searchParams.get("t");
  const scope = classifyCategoryScope(categoryIds);

  // Unpopulated domains (e.g. Audio 3000, Books 7000) or domain-mismatched category filters
  // (`t=tvsearch&cat=2000` or `t=movie&cat=5000`) return honest empty XML without validation leaks.
  if (
    (scope.hasOther && !scope.hasMovie && !scope.hasTv) ||
    (t === "tvsearch" && categoryIds.length > 0 && !scope.hasTv) ||
    (t === "movie" && categoryIds.length > 0 && !scope.hasMovie)
  ) {
    return xmlResponse(serializeRss(getEmptyRssResult(offset)));
  }

  // Mixed Movie + TV category search (e.g. Prowlarr `t=search&cat=2000,5000`) serves BOTH domains.
  if (t === "search" && scope.hasMovie && scope.hasTv) {
    return handleMixedSearch(searchParams, limit, offset, categoryIds);
  }

  // One contract for direct and Prowlarr-forwarded movie requests.
  if (t === "movie" || (t === "search" && scope.hasMovie && !scope.hasTv)) {
    return handleMovieSearch(searchParams, limit, offset, categoryIds, scope.hasMovie);
  }

  return handleTvSearch(searchParams, t, limit, offset, categoryIds, scope.hasTv);
}
