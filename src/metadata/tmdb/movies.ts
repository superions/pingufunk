import { z } from "zod";
import {
  cacheMetadataMiss,
  coalesceMetadata,
  hasMetadataMiss,
  metadataCacheKey,
  tvdbCache,
} from "@/lib/cache";
import { fetchWithRetry } from "@/lib/fetch-retry";
import type { RequestBudgetLike } from "@/types/budget";
import { ProviderResponseError, readBoundedProviderJson } from "@/lib/bounded-provider-json";
import { describeError, logger } from "@/lib/logger";
import type { TmdbMovieData } from "@/types";
import {
  getTmdbApiKey as getApiKey,
  getTmdbApiUrl as getApiUrl,
  getTmdbAuthHeaders as getAuthHeaders,
  parseTmdbMovieDetails,
} from "./client";

const DACH_COUNTRY_CODES = new Set(["DE", "AT", "CH"]);

const movieAlternativeTitlesSchema = z.object({
  alternative_titles: z
    .object({
      titles: z
        .array(z.object({ iso_3166_1: z.string(), title: z.string().max(500) }))
        .max(500)
        .optional(),
    })
    .optional(),
});

function extractDachMovieAliases(payload: unknown, primaryTitles: readonly string[]): string[] {
  const parsed = movieAlternativeTitlesSchema.safeParse(payload);
  if (!parsed.success) return [];
  const entries = parsed.data.alternative_titles?.titles ?? [];
  const seen = new Set(
    primaryTitles.filter(Boolean).map((v) => v.trim().toLocaleLowerCase("de-DE"))
  );
  const aliases: string[] = [];
  for (const entry of entries) {
    if (!DACH_COUNTRY_CODES.has(entry.iso_3166_1.toUpperCase())) continue;
    const trimmed = entry.title.trim();
    const key = trimmed.toLocaleLowerCase("de-DE");
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    aliases.push(trimmed);
  }
  return aliases;
}

/**
 * Get movie info by TMDB ID
 * Uses German locale to get German title and DACH alternative titles
 */
export async function getMovieInfoByTmdbId(
  tmdbId: number,
  budget?: RequestBudgetLike
): Promise<TmdbMovieData | null> {
  if (!tmdbId) {
    return null;
  }

  const apiKey = await getApiKey();
  if (!apiKey) {
    logger.error("TMDB", "No API key configured");
    return null;
  }

  // Check memory cache first
  const cacheKey = metadataCacheKey("tmdb-movie", tmdbId, apiKey);
  const cached = tvdbCache.get(cacheKey);
  if (cached && "germanTitle" in cached) {
    logger.info("TMDB", `Movie cache hit for TMDB ID ${tmdbId}`);
    return cached;
  }

  if (hasMetadataMiss(cacheKey)) return null;

  // A caller-owned search must not inherit another operation's remaining budget.
  if (budget) return fetchAndCacheMovie(tmdbId, apiKey, cacheKey, budget);
  return coalesceMetadata(cacheKey, () => fetchAndCacheMovie(tmdbId, apiKey, cacheKey)).catch(
    () => null
  );
}

async function fetchAndCacheMovie(
  tmdbId: number,
  apiKey: string,
  cacheKey: string,
  budget?: RequestBudgetLike
): Promise<TmdbMovieData | null> {
  try {
    logger.info("TMDB", `Looking up movie by TMDB ID ${tmdbId}`);
    const headers = getAuthHeaders(apiKey);

    // First get the original movie details (for runtime and imdb_id)
    const detailsUrl = getApiUrl(`/movie/${tmdbId}`);
    const detailsResponse = await fetchWithRetry(
      detailsUrl,
      { headers },
      { requestBudget: budget }
    );

    if (!detailsResponse.ok) {
      logger.error("TMDB", `Movie details request failed: ${detailsResponse.status}`);
      void detailsResponse.body?.cancel().catch(() => {});
      if (detailsResponse.status === 404) {
        cacheMetadataMiss(cacheKey);
        return null;
      }
      throw new ProviderResponseError();
    }

    const details = parseTmdbMovieDetails(
      await readBoundedProviderJson(
        detailsResponse,
        budget?.deadlineAt ?? Date.now() + 15_000,
        1024 * 1024
      )
    );
    if (details.id !== tmdbId) throw new ProviderResponseError();

    // Now get the German title plus DACH alternative titles in the same request
    const germanUrl = getApiUrl(
      `/movie/${tmdbId}?language=de-DE&append_to_response=alternative_titles`
    );
    const germanResponse = await fetchWithRetry(germanUrl, { headers }, { requestBudget: budget });

    if (!germanResponse.ok) {
      void germanResponse.body?.cancel().catch(() => {});
      throw new ProviderResponseError();
    }
    const germanRaw = await readBoundedProviderJson(
      germanResponse,
      budget?.deadlineAt ?? Date.now() + 15_000,
      1024 * 1024
    );
    const germanDetails = parseTmdbMovieDetails(germanRaw);
    if (
      germanDetails.id !== tmdbId ||
      germanDetails.release_date !== details.release_date ||
      germanDetails.imdb_id !== details.imdb_id
    )
      throw new ProviderResponseError();
    const germanTitle = germanDetails.title || details.title;
    const aliases = extractDachMovieAliases(germanRaw, [
      details.title,
      details.original_title,
      germanTitle,
    ]);

    const movieData: TmdbMovieData = {
      tmdbId: details.id,
      imdbId: details.imdb_id,
      title: details.original_title || details.title,
      germanTitle: germanTitle,
      ...(aliases.length > 0 ? { aliases } : {}),
      runtime: details.runtime,
      releaseDate: details.release_date,
    };

    logger.info(
      "TMDB",
      `Found movie: "${movieData.title}" (German: "${movieData.germanTitle}"), runtime: ${movieData.runtime} min`
    );

    // Cache using metadata TTL
    tvdbCache.set(cacheKey, movieData);

    return movieData;
  } catch (error) {
    logger.error("TMDB", "Error fetching movie data", describeError(error));
    if (budget) throw new ProviderResponseError();
    return null;
  }
}

/**
 * Get movie info by IMDB ID
 * Uses TMDB /find endpoint to resolve IMDB ID to TMDB ID
 */
export async function getMovieInfoByImdbId(
  imdbId: string,
  budget?: RequestBudgetLike
): Promise<TmdbMovieData | null> {
  if (!imdbId) {
    return null;
  }

  const apiKey = await getApiKey();
  if (!apiKey) {
    logger.error("TMDB", "No API key configured");
    return null;
  }

  // Check memory cache first
  const cacheKey = metadataCacheKey("tmdb-movie-imdb", imdbId, apiKey);
  const cached = tvdbCache.get(cacheKey);
  if (cached && "germanTitle" in cached) {
    logger.info("TMDB", `Movie cache hit for IMDB ID ${imdbId}`);
    return cached;
  }

  if (hasMetadataMiss(cacheKey)) return null;

  if (budget) return fetchAndCacheMovieByImdbId(imdbId, apiKey, cacheKey, budget);
  return coalesceMetadata(cacheKey, () =>
    fetchAndCacheMovieByImdbId(imdbId, apiKey, cacheKey)
  ).catch(() => null);
}

async function fetchAndCacheMovieByImdbId(
  imdbId: string,
  apiKey: string,
  cacheKey: string,
  budget?: RequestBudgetLike
): Promise<TmdbMovieData | null> {
  try {
    logger.info("TMDB", `Looking up movie by IMDB ID ${imdbId}`);
    const headers = getAuthHeaders(apiKey);

    // Use /find endpoint to resolve IMDB ID
    const findUrl = getApiUrl(`/find/${imdbId}?external_source=imdb_id`);
    const findResponse = await fetchWithRetry(findUrl, { headers }, { requestBudget: budget });

    if (!findResponse.ok) {
      logger.error("TMDB", `Find request failed: ${findResponse.status}`);
      void findResponse.body?.cancel().catch(() => {});
      throw new ProviderResponseError();
    }

    const parsed = z
      .object({
        movie_results: z
          .array(z.object({ id: z.number().int().positive().max(2_147_483_647) }))
          .max(100),
      })
      .safeParse(
        await readBoundedProviderJson(
          findResponse,
          budget?.deadlineAt ?? Date.now() + 15_000,
          1024 * 1024
        )
      );
    if (!parsed.success) throw new ProviderResponseError();
    const findData = parsed.data;

    if (!Array.isArray(findData.movie_results)) return null;
    if (findData.movie_results.length === 0) {
      logger.info("TMDB", `No movie found for IMDB ID ${imdbId}`);
      cacheMetadataMiss(cacheKey);
      return null;
    }

    if (findData.movie_results.length !== 1) throw new ProviderResponseError();
    const tmdbId = findData.movie_results[0].id;
    logger.info("TMDB", `Resolved IMDB ID ${imdbId} to TMDB ID ${tmdbId}`);

    // Now get the full movie info using the TMDB ID
    const movieData = await getMovieInfoByTmdbId(tmdbId, budget);
    if (movieData && movieData.imdbId !== imdbId) throw new ProviderResponseError();

    if (movieData) {
      // Also cache under the IMDB ID
      tvdbCache.set(cacheKey, movieData);
    }

    return movieData;
  } catch (error) {
    logger.error("TMDB", "Error resolving IMDB ID", describeError(error));
    if (budget) throw new ProviderResponseError();
    return null;
  }
}
