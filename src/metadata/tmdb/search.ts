import { z } from "zod";
import { fetchWithRetry } from "@/lib/fetch-retry";
import type { RequestBudgetLike } from "@/types/budget";
import { ProviderResponseError, readBoundedProviderJson } from "@/lib/bounded-provider-json";
import { describeError, logger } from "@/lib/logger";
import {
  getTmdbApiKey as getApiKey,
  getTmdbApiUrl as getApiUrl,
  getTmdbAuthHeaders as getAuthHeaders,
  ProgrammeIdentityConflictError,
  type TmdbMultiSearchOutcome,
  type TmdbMultiSearchResult,
} from "./client";

const multiSearchResponseSchema = z.object({
  results: z
    .array(
      z.object({
        id: z.number().int().positive(),
        media_type: z.string(),
        name: z.string().max(500).optional(),
        title: z.string().max(500).optional(),
      })
    )
    .max(100)
    .optional(),
});

/**
 * Search TMDB with multi-search and preserve lookup provenance so callers can distinguish
 * confirmed misses from missing credentials or transient upstream failures.
 */
export async function lookupMultiCategory(query: string): Promise<TmdbMultiSearchOutcome> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { status: "unconfigured", mediaType: "unknown", tmdbId: null };
  }

  const apiKey = await getApiKey();
  if (!apiKey) {
    return { status: "unconfigured", mediaType: "unknown", tmdbId: null };
  }

  try {
    const headers = getAuthHeaders(apiKey);
    const searchUrl = getApiUrl(
      `/search/multi?query=${encodeURIComponent(trimmed)}&language=de-DE`
    );

    const response = await fetchWithRetry(searchUrl, { headers });

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      logger.error("TMDB", `Multi-search request failed: ${response.status}`);
      return { status: "error", mediaType: "unknown", tmdbId: null };
    }

    const parsed = multiSearchResponseSchema.safeParse(
      await readBoundedProviderJson(response, Date.now() + 15_000, 1024 * 1024)
    );
    if (!parsed.success) {
      logger.error("TMDB", "Multi-search response schema invalid");
      return { status: "error", mediaType: "unknown", tmdbId: null };
    }

    const results = parsed.data.results ?? [];
    if (results.length === 0) {
      logger.info("TMDB", `No results for multi-search: "${trimmed}"`);
      return { status: "miss", mediaType: "unknown", tmdbId: null };
    }

    // Find first movie or TV result (skip person and non-video results).
    const mediaResult = results.find((r) => r.media_type === "movie" || r.media_type === "tv");
    if (!mediaResult) {
      return { status: "miss", mediaType: "unknown", tmdbId: null };
    }

    logger.info(
      "TMDB",
      `Multi-search "${trimmed}" -> ${mediaResult.media_type} (ID: ${mediaResult.id})`
    );

    return {
      status: "hit",
      mediaType: mediaResult.media_type as "movie" | "tv",
      tmdbId: mediaResult.id,
    };
  } catch (error) {
    logger.error("TMDB", "Error in multi-search", describeError(error));
    return { status: "error", mediaType: "unknown", tmdbId: null };
  }
}

/**
 * Search TMDB with multi-search to determine if a topic is a movie or TV show.
 * Returns the first matching result's media type.
 */
export async function searchMulti(query: string): Promise<TmdbMultiSearchResult> {
  const outcome = await lookupMultiCategory(query);
  return { mediaType: outcome.mediaType, tmdbId: outcome.tmdbId };
}

export async function findProgrammeIdentity(
  query: string,
  kind: "series" | "movie",
  year: number | null,
  budget: RequestBudgetLike,
  titleKey: (title: string) => string
): Promise<{ available: boolean; ambiguous: boolean; targetId: number | null }> {
  const apiKey = await getApiKey();
  if (!apiKey) return { available: false, ambiguous: false, targetId: null };
  const headers = getAuthHeaders(apiKey);
  const read = async (endpoint: string) => {
    const response = await fetchWithRetry(
      getApiUrl(endpoint),
      { headers },
      { requestBudget: budget, maxRetries: 0 }
    );
    if (!response.ok) {
      void response.body?.cancel();
      throw new ProviderResponseError();
    }
    return readBoundedProviderJson(response, budget.deadlineAt, 1024 * 1024);
  };
  const search = z
    .object({
      total_pages: z.number().int().nonnegative(),
      results: z
        .array(
          z.object({
            id: z.number().int().positive(),
            name: z.string().max(500).optional(),
            original_name: z.string().max(500).optional(),
            title: z.string().max(500).optional(),
            original_title: z.string().max(500).optional(),
            first_air_date: z.string().max(32).optional(),
            release_date: z.string().max(32).optional(),
          })
        )
        .max(50),
    })
    .parse(
      await read(
        `/search/${kind === "series" ? "tv" : "movie"}?query=${encodeURIComponent(query)}&language=de-DE&page=1`
      )
    );
  // A truncated search window cannot establish uniqueness, even if its first page looks unique.
  if (search.total_pages > 1) return { available: true, ambiguous: true, targetId: null };
  const named = search.results.filter((row) =>
    [row.name, row.original_name, row.title, row.original_title].some(
      (name) => name && titleKey(name) === titleKey(query)
    )
  );
  const matching = named.filter(
    (row) =>
      year === null ||
      (kind === "series" ? row.first_air_date : row.release_date)?.slice(0, 4) === String(year)
  );
  const unknownYear =
    year !== null &&
    named.some(
      (row) =>
        !/^\d{4}-\d{2}-\d{2}$/.test(
          (kind === "series" ? row.first_air_date : row.release_date) ?? ""
        )
    );
  if (unknownYear || matching.length > 1)
    return { available: true, ambiguous: true, targetId: null };
  if (!matching.length) return { available: true, ambiguous: false, targetId: null };
  const tmdbId = matching[0].id;
  if (kind === "movie") return { available: true, ambiguous: false, targetId: tmdbId };
  const external = z
    .object({ id: z.literal(tmdbId), tvdb_id: z.number().int().positive().nullable() })
    .parse(await read(`/tv/${tmdbId}/external_ids`));
  if (!external.tvdb_id) return { available: true, ambiguous: false, targetId: null };
  const reverse = z
    .object({ tv_results: z.array(z.object({ id: z.number().int().positive() })).max(50) })
    .parse(await read(`/find/${external.tvdb_id}?external_source=tvdb_id`));
  if (reverse.tv_results.length !== 1 || reverse.tv_results[0].id !== tmdbId)
    throw new ProgrammeIdentityConflictError("Conflicting TVDB/TMDB identity");
  return { available: true, ambiguous: false, targetId: external.tvdb_id };
}
