import { z } from "zod";
import {
  cacheMetadataMiss,
  coalesceMetadata,
  hasMetadataMiss,
  metadataCacheKey,
  tvdbCache,
} from "@/lib/cache";
import { fetchWithRetry } from "@/lib/fetch-retry";
import type { HttpRequestBudget } from "@/lib/fetch-retry";
import { ProviderResponseError, readBoundedProviderJson } from "@/lib/bounded-provider-json";
import { describeError, logger } from "@/lib/logger";
import type { TmdbMovieData } from "@/types";
import {
  getTmdbApiKey as getApiKey,
  getTmdbApiUrl as getApiUrl,
  getTmdbAuthHeaders as getAuthHeaders,
  parseTmdbMovieDetails,
} from "./client";

/**
 * Get movie info by TMDB ID
 * Uses German locale to get German title
 */
export async function getMovieInfoByTmdbId(
  tmdbId: number,
  budget?: HttpRequestBudget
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
  budget?: HttpRequestBudget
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

    // Now get the German title
    const germanUrl = getApiUrl(`/movie/${tmdbId}?language=de-DE`);
    const germanResponse = await fetchWithRetry(germanUrl, { headers }, { requestBudget: budget });

    if (!germanResponse.ok) {
      void germanResponse.body?.cancel().catch(() => {});
      throw new ProviderResponseError();
    }
    const germanDetails = parseTmdbMovieDetails(
      await readBoundedProviderJson(
        germanResponse,
        budget?.deadlineAt ?? Date.now() + 15_000,
        1024 * 1024
      )
    );
    if (
      germanDetails.id !== tmdbId ||
      germanDetails.release_date !== details.release_date ||
      germanDetails.imdb_id !== details.imdb_id
    )
      throw new ProviderResponseError();
    const germanTitle = germanDetails.title || details.title;

    const movieData: TmdbMovieData = {
      tmdbId: details.id,
      imdbId: details.imdb_id,
      title: details.original_title || details.title,
      germanTitle: germanTitle,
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

interface TmdbSearchMovieResult {
  results: Array<{
    id: number;
    title: string;
    original_title: string;
    release_date: string;
  }>;
}

/**
 * Search for a movie by title (and optionally year)
 * Returns the best matching movie from TMDB
 */
export async function searchMovieByTitle(
  title: string,
  year?: number | null
): Promise<TmdbMovieData | null> {
  if (!title) {
    return null;
  }

  const apiKey = await getApiKey();
  if (!apiKey) {
    logger.error("TMDB", "No API key configured");
    return null;
  }

  // Check memory cache first
  const cacheKey = metadataCacheKey("tmdb-movie-search", [title, year], apiKey);
  const cached = tvdbCache.get(cacheKey);
  if (cached && "germanTitle" in cached) {
    logger.info("TMDB", `Movie search cache hit for "${title}" (${year})`);
    return cached;
  }

  if (hasMetadataMiss(cacheKey)) return null;

  return coalesceMetadata(cacheKey, () =>
    fetchAndCacheMovieSearch(title, year, apiKey, cacheKey)
  ).catch(() => null);
}

async function fetchAndCacheMovieSearch(
  title: string,
  year: number | null | undefined,
  apiKey: string,
  cacheKey: string
): Promise<TmdbMovieData | null> {
  try {
    logger.info("TMDB", `Searching movie by title: "${title}"${year ? ` (${year})` : ""}`);
    const headers = getAuthHeaders(apiKey);

    // Search with German language preference
    let searchUrl = getApiUrl(`/search/movie?query=${encodeURIComponent(title)}&language=de-DE`);
    if (year) {
      searchUrl += `&year=${year}`;
    }

    const searchResponse = await fetchWithRetry(searchUrl, { headers });

    if (!searchResponse.ok) {
      logger.error("TMDB", `Movie search request failed: ${searchResponse.status}`);
      return null;
    }

    const searchData: TmdbSearchMovieResult = await searchResponse.json();

    if (!Array.isArray(searchData.results)) return null;
    if (searchData.results.length === 0) {
      logger.info("TMDB", `No movie found for "${title}"`);
      cacheMetadataMiss(cacheKey);
      return null;
    }

    // Get the first (best) match
    const tmdbId = searchData.results[0].id;
    logger.info("TMDB", `Found movie: "${searchData.results[0].title}" (TMDB ID: ${tmdbId})`);

    // Get full movie info
    const movieData = await getMovieInfoByTmdbId(tmdbId);

    if (movieData) {
      tvdbCache.set(cacheKey, movieData);
    }

    return movieData;
  } catch (error) {
    logger.error("TMDB", "Error searching movie", describeError(error));
    return null;
  }
}

/**
 * Get movie info by IMDB ID
 * Uses TMDB /find endpoint to resolve IMDB ID to TMDB ID
 */
export async function getMovieInfoByImdbId(
  imdbId: string,
  budget?: HttpRequestBudget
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
  budget?: HttpRequestBudget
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
