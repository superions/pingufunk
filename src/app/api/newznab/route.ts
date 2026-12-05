import { NextRequest, NextResponse } from "next/server";
import {
  fetchSearchResultsById,
  fetchSearchResultsByString,
  fetchSearchResultsForRssSync,
  fetchMovieSearchResults,
  fetchMovieSearchByQuery,
  fetchMovieSearchForRssSync,
} from "@/services/mediathek";
import { getShowInfoByTvdbId } from "@/services/shows";
import { getMovieInfoByTmdbId, getMovieInfoByImdbId } from "@/services/tmdb";
import {
  serializeRss,
  getEmptyRssResult,
  getValidationRss,
  isMovieCategoryRequest,
  parseNewznabCategoryIds,
} from "@/services/newznab";
import type { TmdbMovieData, TvSearchContext } from "@/types";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { getRadarrMovie } from "@/services/radarr-provider";
import { withIndexerUrl } from "@/lib/indexer-url";
import { getSetting, withSettingsSnapshot } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { recordDecision, withDecisionDiagnostics } from "@/server/decision-diagnostics";
import { describeError, logger } from "@/lib/logger";
import { recordActivity } from "@/server/activity-log";
import {
  parseMovieSearchContext,
  assertMovieSearchGoal,
  MovieSearchContextError,
} from "@/services/movie-search-context";

function normalizeEpisodeParameter(value: string | null): string | null {
  const trimmed = value?.trim() || null;
  if (trimmed === null) return null;
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isSafeInteger(numeric)) return String(numeric);
  }
  const daily = trimmed.match(/^(\d{1,2})\/(\d{1,2})$/);
  return daily ? `${Number(daily[1])}/${Number(daily[2])}` : trimmed;
}

function normalizeSeasonParameter(value: string | null): string | null {
  const trimmed = value?.trim() || null;
  if (trimmed === null || !/^\d+$/.test(trimmed)) return trimmed;
  const numeric = Number(trimmed);
  return Number.isSafeInteger(numeric) ? String(numeric) : trimmed;
}

function parseTvSearchContext(searchParams: URLSearchParams): {
  context: TvSearchContext | null;
  error: string | null;
} {
  const shortEpisode = normalizeEpisodeParameter(searchParams.get("ep"));
  const longEpisode = normalizeEpisodeParameter(searchParams.get("episode"));
  if (shortEpisode !== null && longEpisode !== null && shortEpisode !== longEpisode) {
    return { context: null, error: "Conflicting ep and episode parameters" };
  }

  const rawTvdbId = searchParams.get("tvdbid")?.trim() || null;
  let tvdbId: number | null = null;
  if (rawTvdbId !== null) {
    const parsedId = Number(rawTvdbId);
    if (!/^\d+$/.test(rawTvdbId) || !Number.isSafeInteger(parsedId) || parsedId <= 0) {
      return { context: null, error: "Invalid tvdbid parameter" };
    }
    tvdbId = parsedId;
  }

  return {
    context: {
      query: searchParams.get("q")?.trim() || null,
      tvdbId,
      season: normalizeSeasonParameter(searchParams.get("season")),
      episode: shortEpisode ?? longEpisode,
    },
    error: null,
  };
}

export async function GET(request: NextRequest) {
  const { result, report } = await withDecisionDiagnostics(() => handleIndexerRequest(request));
  result.headers.set("X-Pingufunk-Diagnostic-Id", report.correlationId);
  return result;
}

function extractRssTotal(xml: string): number {
  const totalMatch = xml.match(/total="(\d+)"/);
  if (totalMatch) return Number(totalMatch[1]);
  const itemMatches = xml.match(/<item>/g);
  return itemMatches ? itemMatches.length : 0;
}

function summarizeSearchTarget(searchParams: URLSearchParams): string {
  const parts: string[] = [];
  for (const key of ["tvdbid", "tmdbid", "imdbid", "q", "season", "ep", "episode", "year", "cat"]) {
    const val = searchParams.get(key)?.trim();
    if (val) parts.push(`${key}=${val}`);
  }
  return parts.length ? parts.join(" ") : "RSS";
}

async function handleIndexerRequest(request: NextRequest) {
  try {
    return await withIndexerUrl(request.url, () => handleGet(request));
  } catch (error) {
    logger.error("Newznab", "Indexer configuration failed", {
      ...describeError(error),
    });
    recordActivity({
      category: "error",
      type: "newznab",
      target: summarizeSearchTarget(request.nextUrl.searchParams),
      outcome: "error",
      errorCode: describeError(error).errorName,
    });
    recordDecision("request", "request_failed", "unavailable");
    return NextResponse.json({ error: "Indexer configuration unavailable" }, { status: 503 });
  }
}

async function handleGet(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;

  const t = searchParams.get("t");
  const limit = parsePaginationParameter(searchParams, "limit", 100, 1, 5000);
  const offset = parsePaginationParameter(searchParams, "offset", 0, 0, 2_147_483_647);
  const categoryIds = parseNewznabCategoryIds(searchParams.get("cat"));

  // Handle capabilities request
  if (t === "caps") {
    const xmlContent = `<?xml version="1.0" encoding="UTF-8"?>
<caps>
    <limits max="5000" default="100"/>
    <registration available="no" open="no"/>
    <searching>
        <search available="yes" supportedParams="q"/>
        <tv-search available="yes" supportedParams="q,season,ep,tvdbid"/>
        <movie-search available="yes" supportedParams="q,tmdbid,imdbid,year"/>
        <audio-search available="no" supportedParams="" />
    </searching>
    <categories>
        <category id="2000" name="Movies">
            <subcat id="2040" name="HD"/>
            <subcat id="2030" name="SD"/>
        </category>
        <category id="5000" name="TV">
            <subcat id="5040" name="HD"/>
            <subcat id="5030" name="SD"/>
        </category>
    </categories>
</caps>`;

    return new NextResponse(xmlContent, {
      status: 200,
      headers: { "Content-Type": "application/xml; charset=utf-8" },
    });
  }

  if (limit === null || offset === null || searchParams.getAll("t").length > 1)
    return NextResponse.json({ error: "Invalid search pagination or type" }, { status: 400 });

  return withSettingsSnapshot(() => handleSearch(request, limit, offset, categoryIds));
}

async function handleSearch(
  request: NextRequest,
  limit: number,
  offset: number,
  categoryIds: ReturnType<typeof parseNewznabCategoryIds>
) {
  const searchParams = request.nextUrl.searchParams;
  const t = searchParams.get("t");
  const imdbid = searchParams.get("imdbid");
  const tmdbid = searchParams.get("tmdbid");

  // One contract for direct and Prowlarr-forwarded requests. No invented
  // manual/automatic detection; RSS has no concrete search goal.
  if (t === "movie" || (t === "search" && isMovieCategoryRequest(categoryIds))) {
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
        const body = await fetchMovieSearchForRssSync(limit, offset);
        recordActivity({
          category: "search",
          type: "rss.movie",
          target,
          durationMs: Date.now() - startedAt,
          resultCount: extractRssTotal(body),
          outcome: "ok",
        });
        return new NextResponse(body, {
          headers: { "Content-Type": "application/xml; charset=utf-8" },
        });
      }
      const budget = new HttpRequestBudget();
      let movie: TmdbMovieData | null = null;
      let metadataPartial = false;
      try {
        if (context.tmdbId !== null || context.imdbId !== null)
          movie = await getRadarrMovie(context.tmdbId, context.imdbId, budget);
        if (!movie && context.tmdbId !== null)
          movie = await getMovieInfoByTmdbId(context.tmdbId, budget);
        if (!movie && context.imdbId !== null)
          movie = await getMovieInfoByImdbId(context.imdbId, budget);
      } catch (error) {
        logger.warn("Newznab", "Optional movie metadata lookup failed", {
          provider: "movie-metadata",
          ...describeError(error),
        });
        // An independent text search needs no successful ID lookup. Never
        // reset its budget or stamp the failed lookup's IDs onto candidates.
        if (!context.query) throw new Error("Movie metadata unavailable");
        metadataPartial = true;
        budget.assertAvailable();
      }
      if (movie) assertMovieSearchGoal(context, movie, yearTolerance);
      const body = movie
        ? await fetchMovieSearchResults(movie, limit, offset, budget)
        : context.query
          ? await fetchMovieSearchByQuery(
              context.year === null ? context.query : `${context.query} ${context.year}`,
              limit,
              offset,
              budget
            )
          : serializeRss(getEmptyRssResult(offset));
      recordActivity({
        category: "search",
        type: "movie",
        target,
        durationMs: Date.now() - startedAt,
        resultCount: extractRssTotal(body),
        outcome: metadataPartial ? "partial" : "ok",
        ...(metadataPartial ? { errorCode: "movie_metadata_partial" } : {}),
      });
      return new NextResponse(body, {
        headers: { "Content-Type": "application/xml; charset=utf-8" },
      });
    } catch (error) {
      const summary = describeError(error);
      logger.error("Newznab", "Movie search failed", { provider: "movie", ...summary });
      recordActivity({
        category: "search",
        type: "movie",
        target,
        durationMs: Date.now() - startedAt,
        outcome: "error",
        errorCode: summary.code ?? summary.errorName,
      });
      recordDecision(
        "request",
        error instanceof MovieSearchContextError ? "request_invalid" : "request_failed",
        error instanceof MovieSearchContextError ? "conflicting" : "unavailable"
      );
      if (error instanceof MovieSearchContextError)
        return NextResponse.json({ error: error.message }, { status: 400 });
      return NextResponse.json({ error: "Search temporarily unavailable" }, { status: 503 });
    }
  }

  // Handle TV search requests
  if (t === "tvsearch" || t === "search") {
    const startedAt = Date.now();
    const target = summarizeSearchTarget(searchParams);
    const { context, error: contextError } = parseTvSearchContext(searchParams);
    if (!context) {
      return NextResponse.json(
        { error: contextError ?? "Invalid TV search context" },
        { status: 400 }
      );
    }

    try {
      // Search by TVDB ID
      if (context.tvdbId !== null) {
        const requestBudget = new HttpRequestBudget(32);
        const tvdbData = await getShowInfoByTvdbId(context.tvdbId, requestBudget);
        if (!tvdbData) recordDecision("identity", "identity_missing", "missing");

        if (!tvdbData) {
          if (context.query || context.season || context.episode) {
            const fallbackResults = await fetchSearchResultsByString(
              context,
              limit,
              offset,
              requestBudget
            );
            recordActivity({
              category: "search",
              type: t,
              target,
              durationMs: Date.now() - startedAt,
              resultCount: extractRssTotal(fallbackResults),
              outcome: "ok",
            });
            return new NextResponse(fallbackResults, {
              status: 200,
              headers: { "Content-Type": "application/xml; charset=utf-8" },
            });
          }
          recordActivity({
            category: "search",
            type: t,
            target,
            durationMs: Date.now() - startedAt,
            resultCount: 0,
            outcome: "ok",
          });
          return new NextResponse(serializeRss(getEmptyRssResult(offset)), {
            status: 200,
            headers: { "Content-Type": "application/xml; charset=utf-8" },
          });
        }

        const searchResults = await fetchSearchResultsById(
          tvdbData,
          context,
          limit,
          offset,
          requestBudget
        );
        recordActivity({
          category: "search",
          type: t,
          target,
          durationMs: Date.now() - startedAt,
          resultCount: extractRssTotal(searchResults),
          outcome: "ok",
        });
        return new NextResponse(searchResults, {
          status: 200,
          headers: { "Content-Type": "application/xml; charset=utf-8" },
        });
      }

      // RSS sync (no params) - return dummy result for Sonarr test
      if (!context.query && !context.season && !context.episode && !imdbid && !tmdbid) {
        const searchResults = await fetchSearchResultsForRssSync(limit, offset);
        const total = extractRssTotal(searchResults);
        recordActivity({
          category: "search",
          type: "rss",
          target,
          durationMs: Date.now() - startedAt,
          resultCount: total,
          outcome: "ok",
        });

        // If no results, return an item in the categories requested by the *arr app
        if (searchResults.includes('total="0"')) {
          return new NextResponse(getValidationRss(categoryIds), {
            status: 200,
            headers: { "Content-Type": "application/xml; charset=utf-8" },
          });
        }

        return new NextResponse(searchResults, {
          status: 200,
          headers: { "Content-Type": "application/xml; charset=utf-8" },
        });
      }

      // Search by query string
      const searchResults = await fetchSearchResultsByString(context, limit, offset);
      recordActivity({
        category: "search",
        type: t,
        target,
        durationMs: Date.now() - startedAt,
        resultCount: extractRssTotal(searchResults),
        outcome: "ok",
      });
      return new NextResponse(searchResults, {
        status: 200,
        headers: { "Content-Type": "application/xml; charset=utf-8" },
      });
    } catch (error) {
      const summary = describeError(error);
      recordDecision("request", "request_failed", "unavailable");
      logger.error("Newznab", "TV search failed", { provider: "tv", type: t, ...summary });
      recordActivity({
        category: "search",
        type: t,
        target,
        durationMs: Date.now() - startedAt,
        outcome: "error",
        errorCode: summary.code ?? summary.errorName,
      });
      return NextResponse.json({ error: "Search temporarily unavailable" }, { status: 503 });
    }
  }

  return NextResponse.json({ error: "Not found" }, { status: 404 });
}

function parsePaginationParameter(
  params: URLSearchParams,
  key: string,
  fallback: number,
  minimum: number,
  maximum: number
): number | null {
  const values = params.getAll(key);
  if (values.length === 0) return fallback;
  if (values.length !== 1 || !/^\d+$/.test(values[0])) return null;
  const value = Number(values[0]);
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum ? value : null;
}
