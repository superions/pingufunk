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
} from "@/matching/mediathek";
import { resolveMovie, resolveSeries } from "@/metadata";
import "@/inventory/arr-metadata-bridge";
import {
  buildDetailsRss,
  getCapabilitiesXml,
  getEmptyRssResult,
  getValidationRss,
  newznabErrorResponse,
  parseNewznabCategoryIds,
  serializeRss,
} from "@/protocol/newznab";
import {
  decodeReleaseFromSearchParams,
  generateFakeNzb,
  nzbAttachmentFilename,
} from "@/protocol/nzb-release";
import { classifyCategoryScope } from "@/lib/newznab-taxonomy";
import { verifyApiKey } from "@/lib/api-key-auth";
import type { TmdbMovieData, TvSearchContext } from "@/types";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { withIndexerApiKey, withIndexerUrl } from "@/lib/indexer-url";
import { getSetting, withSettingsSnapshot } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { recordDecision, withDecisionDiagnostics } from "@/lib/decision-diagnostics-runtime";
import { describeError, logger } from "@/lib/logger";
import { recordActivity } from "@/lib/activity-log";
import {
  parseMovieSearchContext,
  assertMovieSearchGoal,
  MovieSearchContextError,
} from "@/matching/movie-search-context";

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

function parseOptionalPositiveInt(
  searchParams: URLSearchParams,
  key: string
): { value: number | null; error: string | null } {
  const values = searchParams.getAll(key);
  if (values.length === 0) return { value: null, error: null };
  if (values.length > 1) return { value: null, error: `Duplicate ${key} parameter` };
  const raw = values[0].trim();
  if (!raw) return { value: null, error: null };
  const parsed = Number(raw);
  if (
    !/^\d+$/.test(raw) ||
    !Number.isSafeInteger(parsed) ||
    parsed <= 0 ||
    parsed > 2_147_483_647
  ) {
    return { value: null, error: `Invalid ${key} parameter` };
  }
  return { value: parsed, error: null };
}

function parseOptionalImdbId(searchParams: URLSearchParams): {
  value: string | null;
  error: string | null;
} {
  const values = searchParams.getAll("imdbid");
  if (values.length === 0) return { value: null, error: null };
  if (values.length > 1) return { value: null, error: "Duplicate imdbid parameter" };
  const raw = values[0].trim();
  if (!raw) return { value: null, error: null };
  if (!/^(?:tt)?\d{7,10}$/i.test(raw)) {
    return { value: null, error: "Invalid imdbid parameter" };
  }
  const lower = raw.toLowerCase();
  return { value: lower.startsWith("tt") ? lower : `tt${lower}`, error: null };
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

  const tvdb = parseOptionalPositiveInt(searchParams, "tvdbid");
  if (tvdb.error) return { context: null, error: tvdb.error };
  const tmdb = parseOptionalPositiveInt(searchParams, "tmdbid");
  if (tmdb.error) return { context: null, error: tmdb.error };
  const tvmaze = parseOptionalPositiveInt(searchParams, "tvmazeid");
  if (tvmaze.error) return { context: null, error: tvmaze.error };
  const rage = parseOptionalPositiveInt(searchParams, "rid");
  if (rage.error) return { context: null, error: rage.error };
  const imdb = parseOptionalImdbId(searchParams);
  if (imdb.error) return { context: null, error: imdb.error };

  return {
    context: {
      query: searchParams.get("q")?.trim() || null,
      tvdbId: tvdb.value,
      imdbId: imdb.value,
      tmdbId: tmdb.value,
      tvMazeId: tvmaze.value,
      tvRageId: rage.value,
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
  for (const key of [
    "tvdbid",
    "tmdbid",
    "imdbid",
    "tvmazeid",
    "rid",
    "q",
    "season",
    "ep",
    "episode",
    "year",
    "genre",
    "cat",
  ]) {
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
    return newznabErrorResponse(900, "Indexer configuration unavailable", 503);
  }
}

async function handleGet(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;

  if (searchParams.getAll("t").length > 1) {
    return newznabErrorResponse(201, "Incorrect parameter", 200);
  }
  const t = searchParams.get("t");

  // Validate optional output format `o` (`xml` or omitted only) and `extended` (`0` or `1`).
  const outputFormat = searchParams.get("o")?.trim().toLowerCase() ?? null;
  if (outputFormat !== null && outputFormat !== "" && outputFormat !== "xml") {
    return newznabErrorResponse(201, "Unsupported output format", 200);
  }
  const extendedParam = searchParams.get("extended")?.trim() ?? null;
  if (
    extendedParam !== null &&
    extendedParam !== "" &&
    extendedParam !== "0" &&
    extendedParam !== "1"
  ) {
    return newznabErrorResponse(201, "Invalid extended parameter", 200);
  }

  // Handle capabilities request (publicly readable per Newznab spec)
  if (t === "caps") {
    return new NextResponse(getCapabilitiesXml(), {
      status: 200,
      headers: { "Content-Type": "application/xml; charset=utf-8" },
    });
  }

  // Optional secret API-key guard; misconfigured credentials fail closed with HTTP 503 <error code="900"/>.
  const auth = await verifyApiKey(request);
  if (!auth.ok) {
    return auth.reason === "misconfigured"
      ? newznabErrorResponse(900, "API key configuration unavailable", 503)
      : newznabErrorResponse(100, "Incorrect user credentials", 200);
  }

  if (t === "music" || t === "book") {
    return newznabErrorResponse(203, "Function not available", 200);
  }

  // Stateless NZB download (`t=get&id=<token>`) and single-item details (`t=details&id=<token>`).
  if (t === "get" || t === "details") {
    const decoded = decodeReleaseFromSearchParams(searchParams);
    if (!decoded.ok) {
      return decoded.reason === "missing"
        ? newznabErrorResponse(200, "Missing parameter", 200)
        : newznabErrorResponse(300, "No such item", 200);
    }
    const { release } = decoded;
    if (t === "details") {
      const id = searchParams.get("id")?.trim() || searchParams.get("token")?.trim() || "details";
      const xml = withIndexerApiKey(auth.queryApiKey, () => buildDetailsRss(release, id));
      return new NextResponse(xml, {
        status: 200,
        headers: {
          "Content-Type": "application/xml; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    if (release.mediaExpectations?.programmeBinding) {
      try {
        const { validateReleaseSource } = await import("@/downloads/source-enqueue");
        await validateReleaseSource(release.url, release.mediaExpectations);
      } catch {
        return newznabErrorResponse(
          300,
          "Source binding changed; search and verify the source again",
          200
        );
      }
    }
    const nzbContent = generateFakeNzb(release);
    return new NextResponse(nzbContent, {
      status: 200,
      headers: {
        "Content-Type": "application/x-nzb",
        "Content-Disposition": `attachment; filename="${nzbAttachmentFilename()}"`,
      },
    });
  }

  if (t !== "tvsearch" && t !== "movie" && t !== "search") {
    return newznabErrorResponse(202, "No such function", 200);
  }

  const limit = parsePaginationParameter(searchParams, "limit", 100, 1, 5000);
  const offset = parsePaginationParameter(searchParams, "offset", 0, 0, 2_147_483_647);
  if (limit === null || offset === null) {
    return newznabErrorResponse(201, "Invalid search pagination", 200);
  }

  const categoryIds = parseNewznabCategoryIds(searchParams.get("cat"));
  return withIndexerApiKey(auth.queryApiKey, () =>
    withSettingsSnapshot(() => handleSearch(request, limit, offset, categoryIds))
  );
}

async function handleSearch(
  request: NextRequest,
  limit: number,
  offset: number,
  categoryIds: string[]
) {
  const searchParams = request.nextUrl.searchParams;
  const t = searchParams.get("t");
  const scope = classifyCategoryScope(categoryIds);

  // Unpopulated domains (e.g. Audio 3000, Books 7000) or TV searches restricted to non-TV
  // categories (e.g. `t=tvsearch&cat=2000`) return honest empty XML without validation leaks.
  if (
    (scope.hasOther && !scope.hasMovie && !scope.hasTv) ||
    (t === "tvsearch" && categoryIds.length > 0 && !scope.hasTv)
  ) {
    return new NextResponse(serializeRss(getEmptyRssResult(offset)), {
      status: 200,
      headers: { "Content-Type": "application/xml; charset=utf-8" },
    });
  }

  // Mixed Movie + TV category search (e.g. Prowlarr `t=search&cat=2000,5000`) serves BOTH domains.
  if (t === "search" && scope.hasMovie && scope.hasTv) {
    const startedAt = Date.now();
    const target = summarizeSearchTarget(searchParams);
    const query = searchParams.get("q")?.trim() || null;
    try {
      const body = query
        ? await fetchMixedSearchByQuery(query, limit, offset, categoryIds)
        : await fetchMixedSearchForRssSync(limit, offset, categoryIds);
      const total = extractRssTotal(body);
      recordActivity({
        category: "search",
        type: query ? "search.mixed" : "rss.mixed",
        target,
        durationMs: Date.now() - startedAt,
        resultCount: total,
        outcome: "ok",
      });
      if (!query && offset === 0 && total === 0) {
        return new NextResponse(getValidationRss(categoryIds), {
          status: 200,
          headers: { "Content-Type": "application/xml; charset=utf-8" },
        });
      }
      return new NextResponse(body, {
        status: 200,
        headers: { "Content-Type": "application/xml; charset=utf-8" },
      });
    } catch (error) {
      const summary = describeError(error);
      recordDecision("request", "request_failed", "unavailable");
      logger.error("Newznab", "Mixed search failed", { provider: "mixed", ...summary });
      recordActivity({
        category: "search",
        type: "search.mixed",
        target,
        durationMs: Date.now() - startedAt,
        outcome: "error",
        errorCode: summary.code ?? summary.errorName,
      });
      return newznabErrorResponse(900, "Search temporarily unavailable", 503);
    }
  }

  // One contract for direct and Prowlarr-forwarded movie requests.
  if (t === "movie" || (t === "search" && scope.hasMovie && !scope.hasTv)) {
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
        recordActivity({
          category: "search",
          type: "rss.movie",
          target,
          durationMs: Date.now() - startedAt,
          resultCount: extractRssTotal(body),
          outcome: "ok",
        });
        return new NextResponse(body, {
          status: 200,
          headers: { "Content-Type": "application/xml; charset=utf-8" },
        });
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
        status: 200,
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
      if (error instanceof MovieSearchContextError) {
        return newznabErrorResponse(201, error.message, 200);
      }
      return newznabErrorResponse(900, "Search temporarily unavailable", 503);
    }
  }

  // Handle TV search & TV/generic RSS requests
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

    // Search by TVDB ID or external Newznab series IDs (`imdbid`, `tmdbid`, `tvmazeid`, `rid`)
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
          recordActivity({
            category: "search",
            type: t ?? "tvsearch",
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
          type: t ?? "tvsearch",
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

      const resolvedContext: TvSearchContext = { ...context, tvdbId: tvdbData.id };
      const searchResults = await fetchSearchResultsById(
        tvdbData,
        resolvedContext,
        limit,
        offset,
        requestBudget,
        categoryIds
      );
      recordActivity({
        category: "search",
        type: t ?? "tvsearch",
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

    // RSS sync (no query or IDs) - validation item strictly ONLY on offset === 0 when empty
    if (!context.query && !context.season && !context.episode) {
      const searchResults = await fetchSearchResultsForRssSync(limit, offset, categoryIds);
      const total = extractRssTotal(searchResults);
      recordActivity({
        category: "search",
        type: "rss",
        target,
        durationMs: Date.now() - startedAt,
        resultCount: total,
        outcome: "ok",
      });

      if (offset === 0 && total === 0 && (categoryIds.length === 0 || scope.hasTv)) {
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
    const searchResults = await fetchSearchResultsByString(
      context,
      limit,
      offset,
      undefined,
      categoryIds
    );
    recordActivity({
      category: "search",
      type: t ?? "tvsearch",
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
      type: t ?? "tvsearch",
      target,
      durationMs: Date.now() - startedAt,
      outcome: "error",
      errorCode: summary.code ?? summary.errorName,
    });
    return newznabErrorResponse(900, "Search temporarily unavailable", 503);
  }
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
