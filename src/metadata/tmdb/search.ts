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
  type TmdbMultiSearchResult,
} from "./client";

const tmdbMultiSearchResponseSchema = z.object({
  results: z
    .array(
      z.object({
        id: z.number().int().positive(),
        media_type: z.string(),
      })
    )
    .max(100)
    .optional(),
});

export interface TmdbCheckedMultiSearchResult extends TmdbMultiSearchResult {
  /** True only when TMDB responded with HTTP 200 and valid JSON (safe to cache). */
  authoritative: boolean;
}

/**
 * Search TMDB multi-search with bounded JSON + Zod validation and explicit provenance so
 * callers never permanently cache `"unknown"` on missing keys or transient TMDB errors.
 */
export async function searchMultiChecked(
  query: string,
  budget?: RequestBudgetLike
): Promise<TmdbCheckedMultiSearchResult> {
  if (!query) {
    return { mediaType: "unknown", tmdbId: null, authoritative: false };
  }

  const apiKey = await getApiKey();
  if (!apiKey) {
    logger.error("TMDB", "No API key configured");
    return { mediaType: "unknown", tmdbId: null, authoritative: false };
  }

  try {
    const headers = getAuthHeaders(apiKey);
    const searchUrl = getApiUrl(`/search/multi?query=${encodeURIComponent(query)}&language=de-DE`);

    const response = await fetchWithRetry(searchUrl, { headers }, { requestBudget: budget });

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      logger.error("TMDB", `Multi-search request failed: ${response.status}`);
      return { mediaType: "unknown", tmdbId: null, authoritative: false };
    }

    const parsed = tmdbMultiSearchResponseSchema.safeParse(
      await readBoundedProviderJson(response, budget?.deadlineAt ?? Date.now() + 15_000, 512 * 1024)
    );
    if (!parsed.success) {
      logger.warn("TMDB", `Invalid multi-search payload for "${query}"`);
      return { mediaType: "unknown", tmdbId: null, authoritative: false };
    }

    const results = parsed.data.results ?? [];
    if (results.length === 0) {
      logger.info("TMDB", `No results for multi-search: "${query}"`);
      return { mediaType: "unknown", tmdbId: null, authoritative: true };
    }

    // Find first movie or TV result (skip person results)
    const mediaResult = results.find((r) => r.media_type === "movie" || r.media_type === "tv");

    if (!mediaResult) {
      return { mediaType: "unknown", tmdbId: null, authoritative: true };
    }

    logger.info(
      "TMDB",
      `Multi-search "${query}" -> ${mediaResult.media_type} (ID: ${mediaResult.id})`
    );

    return {
      mediaType: mediaResult.media_type as "movie" | "tv",
      tmdbId: mediaResult.id,
      authoritative: true,
    };
  } catch (error) {
    logger.error("TMDB", "Error in multi-search", describeError(error));
    return { mediaType: "unknown", tmdbId: null, authoritative: false };
  }
}

/**
 * Search TMDB with multi-search to determine if a topic is a movie or TV show.
 * Returns the first matching result's media type.
 */
export async function searchMulti(
  query: string,
  budget?: RequestBudgetLike
): Promise<TmdbMultiSearchResult> {
  const { mediaType, tmdbId } = await searchMultiChecked(query, budget);
  return { mediaType, tmdbId };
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
