import { z } from "zod";
import {
  cacheMetadataMiss,
  coalesceMetadata,
  hasMetadataMiss,
  metadataCacheKey,
  tvdbCache,
} from "@/lib/cache";
import { FetchBudgetError, fetchWithRetry } from "@/lib/fetch-retry";
import type { RequestBudgetLike } from "@/types/budget";
import { ProviderResponseError, readBoundedProviderJson } from "@/lib/bounded-provider-json";
import { describeError, logger } from "@/lib/logger";
import type { TvdbAlias, TvdbData, TvdbEpisode } from "@/types";
import {
  getTmdbApiKey as getApiKey,
  getTmdbApiUrl as getApiUrl,
  getTmdbAuthHeaders as getAuthHeaders,
} from "./client";

const DACH_COUNTRY_CODES = new Set(["DE", "AT", "CH"]);
/** TMDB v3 `append_to_response` allows at most 20 sub-requests per call. */
const MAX_TMDB_APPEND_SEASONS = 20;
const SEASON_BATCH_CONCURRENCY = 3;
const SEASON_FALLBACK_CONCURRENCY = 4;

export async function getShowInfoByTvdbId(
  tvdbId: number,
  budget?: RequestBudgetLike,
  knownTmdbId?: number | null
): Promise<TvdbData | null> {
  if (tvdbId === undefined || tvdbId === null) {
    return null;
  }

  const apiKey = await getApiKey();
  if (!apiKey) {
    return null;
  }

  const cacheKey = metadataCacheKey("tmdb-series", tvdbId, apiKey);
  const cached = tvdbCache.get(cacheKey);
  if (cached && "episodes" in cached) {
    return cached;
  }

  if (hasMetadataMiss(cacheKey)) return null;
  if (budget) return fetchAndCacheSeriesData(tvdbId, apiKey, cacheKey, budget, knownTmdbId);
  return coalesceMetadata(cacheKey, () =>
    fetchAndCacheSeriesData(tvdbId, apiKey, cacheKey, undefined, knownTmdbId)
  ).catch(() => null);
}

const tmdbSeriesDetailsSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1).max(500),
  original_name: z.string().max(500).optional(),
  seasons: z.array(z.object({ season_number: z.number().int().nonnegative() })).max(1000),
  external_ids: z
    .object({
      tvdb_id: z.number().int().positive().nullable().optional(),
    })
    .optional(),
  alternative_titles: z
    .object({
      results: z
        .array(
          z.object({
            iso_3166_1: z.string(),
            title: z.string().max(500),
          })
        )
        .max(500),
    })
    .optional(),
  translations: z
    .object({
      translations: z
        .array(
          z.object({
            iso_639_1: z.string(),
            data: z.object({ name: z.string().max(500).optional() }),
          })
        )
        .max(1000),
    })
    .optional(),
});

const tmdbSeasonPayloadSchema = z.object({
  episodes: z
    .array(
      z.object({
        name: z.string().nullable().optional(),
        season_number: z.number().int().nonnegative(),
        episode_number: z.number().int().nonnegative(),
        air_date: z.string().nullable().optional(),
        runtime: z.number().finite().nonnegative().nullable().optional(),
      })
    )
    .max(100_000),
});

type TmdbSeriesDetails = z.infer<typeof tmdbSeriesDetailsSchema>;

async function mapWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  let fatalError: unknown = null;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (fatalError === null) {
        const current = index++;
        if (current >= items.length) return;
        try {
          await worker(items[current]);
        } catch (error) {
          fatalError = error;
          return;
        }
      }
    })
  );
  if (fatalError !== null) throw fatalError;
}

function parseSeasonEpisodes(payload: unknown, expectedSeasonNumber: number): TvdbEpisode[] {
  const seasonData = tmdbSeasonPayloadSchema.parse(payload);
  const episodes: TvdbEpisode[] = [];
  for (const ep of seasonData.episodes) {
    if (ep.season_number !== expectedSeasonNumber) throw new ProviderResponseError();
    const aired = ep.air_date ? new Date(ep.air_date) : null;
    episodes.push({
      name: ep.name || "",
      nameLanguage: "de",
      aired: aired && Number.isFinite(aired.getTime()) ? aired : null,
      runtime: ep.runtime || null,
      seasonNumber: ep.season_number,
      episodeNumber: ep.episode_number,
    });
  }
  return episodes;
}

async function fetchSingleSeason(
  tmdbId: number,
  seasonNumber: number,
  headers: HeadersInit,
  budget?: RequestBudgetLike
): Promise<
  | { status: "ok"; episodes: TvdbEpisode[] }
  | { status: "not_found" }
  | { status: "error"; error: unknown }
> {
  try {
    const seasonUrl = getApiUrl(`/tv/${tmdbId}/season/${seasonNumber}?language=de-DE`);
    const seasonResponse = await fetchWithRetry(seasonUrl, { headers }, { requestBudget: budget });
    if (seasonResponse.status === 404) {
      void seasonResponse.body?.cancel().catch(() => {});
      return { status: "not_found" };
    }
    if (!seasonResponse.ok) {
      void seasonResponse.body?.cancel().catch(() => {});
      return { status: "error", error: new ProviderResponseError() };
    }
    const raw = await readBoundedProviderJson(
      seasonResponse,
      budget?.deadlineAt ?? Date.now() + 15_000,
      5 * 1024 * 1024
    );
    return { status: "ok", episodes: parseSeasonEpisodes(raw, seasonNumber) };
  } catch (error) {
    if (error instanceof FetchBudgetError) throw error;
    return { status: "error", error };
  }
}

async function fetchBatchedSeasons(
  tmdbId: number,
  seasonNumbers: readonly number[],
  headers: HeadersInit,
  budget?: RequestBudgetLike
): Promise<{
  resolved: Map<number, TvdbEpisode[]>;
  missing: number[];
}> {
  const append = seasonNumbers.map((n) => `season/${n}`).join(",");
  const batchUrl = getApiUrl(`/tv/${tmdbId}?language=de-DE&append_to_response=${append}`);
  const response = await fetchWithRetry(batchUrl, { headers }, { requestBudget: budget });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new ProviderResponseError();
  }
  const raw = await readBoundedProviderJson(
    response,
    budget?.deadlineAt ?? Date.now() + 15_000,
    10 * 1024 * 1024
  );
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProviderResponseError();
  }
  const record = raw as Record<string, unknown>;
  if ("id" in record && record.id !== tmdbId) {
    throw new ProviderResponseError();
  }

  const resolved = new Map<number, TvdbEpisode[]>();
  const missing: number[] = [];
  for (const seasonNumber of seasonNumbers) {
    const key = `season/${seasonNumber}`;
    if (!(key in record) || record[key] == null) {
      missing.push(seasonNumber);
      continue;
    }
    resolved.set(seasonNumber, parseSeasonEpisodes(record[key], seasonNumber));
  }
  return { resolved, missing };
}

async function fetchTmdbSeriesDetails(
  tmdbId: number,
  apiKey: string,
  budget?: RequestBudgetLike
): Promise<{ status: "ok"; details: TmdbSeriesDetails } | { status: "not_found" }> {
  const headers = getAuthHeaders(apiKey);
  const detailsUrl = getApiUrl(
    `/tv/${tmdbId}?append_to_response=translations,alternative_titles,external_ids`
  );
  const detailsResponse = await fetchWithRetry(detailsUrl, { headers }, { requestBudget: budget });

  if (detailsResponse.status === 404) {
    void detailsResponse.body?.cancel().catch(() => {});
    return { status: "not_found" };
  }
  if (!detailsResponse.ok) {
    void detailsResponse.body?.cancel().catch(() => {});
    logger.error("TMDB", `Details request failed: ${detailsResponse.status}`);
    throw new ProviderResponseError();
  }

  const details = tmdbSeriesDetailsSchema.parse(
    await readBoundedProviderJson(
      detailsResponse,
      budget?.deadlineAt ?? Date.now() + 15_000,
      5 * 1024 * 1024
    )
  );
  if (details.id !== tmdbId) throw new ProviderResponseError();
  return { status: "ok", details };
}

async function fetchAndCacheSeriesData(
  tvdbId: number,
  apiKey: string,
  cacheKey: string,
  budget?: RequestBudgetLike,
  knownTmdbId?: number | null
): Promise<TvdbData | null> {
  try {
    // Fast path: use known ArrSeries.tmdbId directly, failing closed on external_ids.tvdb_id mismatch
    // or 404 by falling back to `/find/{tvdbId}`.
    if (knownTmdbId && Number.isSafeInteger(knownTmdbId) && knownTmdbId > 0) {
      const direct = await fetchTmdbSeriesDetails(knownTmdbId, apiKey, budget);
      if (direct.status === "ok" && direct.details.external_ids?.tvdb_id === tvdbId) {
        return await buildShowFromDetails(tvdbId, direct.details, apiKey, cacheKey, budget);
      }
    }

    logger.info("TMDB", `Looking up TVDB ID ${tvdbId}`);
    const headers = getAuthHeaders(apiKey);
    const findUrl = getApiUrl(`/find/${tvdbId}?external_source=tvdb_id`);

    const findResponse = await fetchWithRetry(findUrl, { headers }, { requestBudget: budget });

    if (!findResponse.ok) {
      void findResponse.body?.cancel().catch(() => {});
      logger.error("TMDB", `Find request failed: ${findResponse.status}`);
      throw new ProviderResponseError();
    }

    const findData = z
      .object({
        tv_results: z
          .array(z.object({ id: z.number().int().positive(), name: z.string().optional() }))
          .max(1000),
      })
      .parse(
        await readBoundedProviderJson(
          findResponse,
          budget?.deadlineAt ?? Date.now() + 15_000,
          1024 * 1024
        )
      );
    if (!Array.isArray(findData.tv_results)) return null;
    if (findData.tv_results.length === 0) {
      logger.info("TMDB", `No show found for TVDB ID ${tvdbId}`);
      cacheMetadataMiss(cacheKey);
      return null;
    }
    if (findData.tv_results.length !== 1) throw new ProviderResponseError();

    const tmdbShow = findData.tv_results[0];
    logger.info("TMDB", `Found show: "${tmdbShow.name}" (TMDB ID: ${tmdbShow.id})`);
    const detailsResult = await fetchTmdbSeriesDetails(tmdbShow.id, apiKey, budget);
    if (detailsResult.status !== "ok") throw new ProviderResponseError();
    return await buildShowFromDetails(tvdbId, detailsResult.details, apiKey, cacheKey, budget);
  } catch (error) {
    if (error instanceof FetchBudgetError) throw error;
    logger.error("TMDB", "Error fetching data", describeError(error));
    if (budget) throw new ProviderResponseError();
    return null;
  }
}

async function buildShowFromDetails(
  tvdbId: number,
  details: TmdbSeriesDetails,
  apiKey: string,
  cacheKey: string,
  budget?: RequestBudgetLike
): Promise<TvdbData | null> {
  const tmdbId = details.id;
  const headers = getAuthHeaders(apiKey);

  // Prefer a real TMDB "de" translation; when absent, fall back to original_name rather than
  // English `name` so German/Austrian originals retain their Mediathek search title.
  let germanName = details.original_name || details.name;
  if (details.translations?.translations) {
    const germanTranslation = details.translations.translations.find((t) => t.iso_639_1 === "de");
    if (germanTranslation?.data?.name) {
      germanName = germanTranslation.data.name;
    }
  }
  logger.info("TMDB", `German name: "${germanName}"`);

  // Extract DACH (`DE`/`AT`/`CH`) alternative titles (e.g. "Maria Wern, Kripo Gotland").
  const seenAliases = new Set(
    [details.name, germanName].filter(Boolean).map((v) => v.trim().toLocaleLowerCase("de-DE"))
  );
  const aliases: TvdbAlias[] = [];
  for (const entry of details.alternative_titles?.results ?? []) {
    if (!DACH_COUNTRY_CODES.has(entry.iso_3166_1.toUpperCase())) continue;
    const trimmed = entry.title.trim();
    const key = trimmed.toLocaleLowerCase("de-DE");
    if (!trimmed || seenAliases.has(key)) continue;
    seenAliases.add(key);
    aliases.push({ name: trimmed, language: "deu" });
  }

  // Include Season 0 (Specials) alongside regular seasons; downstream YouTube/runtime heuristics
  // already guard `seasonNumber > 0` where only regular seasons apply.
  const seasonNumbers = [...new Set(details.seasons.map((s) => s.season_number))].sort(
    (a, b) => a - b
  );
  const chunks: number[][] = [];
  for (let i = 0; i < seasonNumbers.length; i += MAX_TMDB_APPEND_SEASONS) {
    chunks.push(seasonNumbers.slice(i, i + MAX_TMDB_APPEND_SEASONS));
  }

  const episodesBySeason = new Map<number, TvdbEpisode[]>();
  const fallbackSeasons: number[] = [];
  let succeededSeasons = 0;
  let transientFailedSeasons = 0;

  await mapWithConcurrency(chunks, SEASON_BATCH_CONCURRENCY, async (chunk) => {
    if (chunk.length === 1) {
      const seasonNumber = chunk[0];
      const single = await fetchSingleSeason(tmdbId, seasonNumber, headers, budget);
      if (single.status === "ok") {
        episodesBySeason.set(seasonNumber, single.episodes);
        succeededSeasons++;
      } else if (single.status === "error") {
        transientFailedSeasons++;
        logger.warn("TMDB", `Error fetching season ${seasonNumber}`, describeError(single.error));
      }
      return;
    }

    try {
      const { resolved, missing } = await fetchBatchedSeasons(tmdbId, chunk, headers, budget);
      for (const [seasonNumber, seasonEpisodes] of resolved) {
        episodesBySeason.set(seasonNumber, seasonEpisodes);
        succeededSeasons++;
      }
      if (missing.length > 0) {
        fallbackSeasons.push(...missing);
      }
    } catch (error) {
      if (error instanceof FetchBudgetError) throw error;
      logger.warn(
        "TMDB",
        `Batched season lookup failed for ${chunk.length} seasons; isolating individually`,
        describeError(error)
      );
      fallbackSeasons.push(...chunk);
    }
  });

  if (fallbackSeasons.length > 0) {
    await mapWithConcurrency(fallbackSeasons, SEASON_FALLBACK_CONCURRENCY, async (seasonNumber) => {
      const single = await fetchSingleSeason(tmdbId, seasonNumber, headers, budget);
      if (single.status === "ok") {
        episodesBySeason.set(seasonNumber, single.episodes);
        succeededSeasons++;
      } else if (single.status === "error") {
        transientFailedSeasons++;
        logger.warn(
          "TMDB",
          `Isolated fallback failed for season ${seasonNumber}`,
          describeError(single.error)
        );
      }
    });
  }

  // Fail closed when every non-404 season errored so an upstream outage never caches an empty show.
  if (seasonNumbers.length > 0 && succeededSeasons === 0 && transientFailedSeasons > 0) {
    if (budget) throw new ProviderResponseError();
    return null;
  }

  const episodes: TvdbEpisode[] = [];
  for (const seasonNumber of seasonNumbers) {
    const seasonEpisodes = episodesBySeason.get(seasonNumber);
    if (seasonEpisodes) {
      episodes.push(...seasonEpisodes);
    }
  }
  episodes.sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);

  logger.info("TMDB", `Loaded ${episodes.length} episodes for "${details.name}"`);

  const tvdbData: TvdbData = {
    id: tvdbId,
    name: details.name,
    germanName,
    aliases,
    episodeNameLanguage: "de",
    episodes,
  };

  if (transientFailedSeasons === 0) {
    tvdbCache.set(cacheKey, tvdbData);
  }

  return tvdbData;
}

const tmdbFindTvResultsSchema = z.object({
  tv_results: z
    .array(z.object({ id: z.number().int().positive() }))
    .max(50)
    .optional(),
});

const tmdbExternalIdsSchema = z.object({
  tvdb_id: z.number().int().positive().nullable().optional(),
});

/**
 * Resolve a TVDB series ID from external Newznab IDs (`tmdbId`, `imdbId`, `tvRageId`) via TMDB v3
 * without requiring a configured Sonarr instance.
 */
export async function findTvdbIdByExternalId(
  input: {
    imdbId?: string | null;
    tmdbId?: number | null;
    tvRageId?: number | null;
  },
  budget?: RequestBudgetLike
): Promise<number | null> {
  const apiKey = await getApiKey();
  if (!apiKey) return null;

  const headers = getAuthHeaders(apiKey);
  const deadline = budget?.deadlineAt ?? Date.now() + 15_000;
  let tmdbSeriesId =
    input.tmdbId && Number.isSafeInteger(input.tmdbId) && input.tmdbId > 0 ? input.tmdbId : null;

  const lookupTmdbBySource = async (externalId: string, source: "imdb_id" | "tvrage_id") => {
    const response = await fetchWithRetry(
      getApiUrl(`/find/${encodeURIComponent(externalId)}?external_source=${source}`),
      { headers },
      { requestBudget: budget }
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const payload = tmdbFindTvResultsSchema.parse(
      await readBoundedProviderJson(response, deadline, 512 * 1024)
    );
    return payload.tv_results?.[0]?.id ?? null;
  };

  try {
    if (tmdbSeriesId === null && input.imdbId) {
      const normalized = /^tt\d+$/i.test(input.imdbId.trim())
        ? input.imdbId.trim().toLowerCase()
        : /^\d+$/.test(input.imdbId.trim())
          ? `tt${input.imdbId.trim()}`
          : null;
      if (normalized) tmdbSeriesId = await lookupTmdbBySource(normalized, "imdb_id");
    }
    if (tmdbSeriesId === null && input.tvRageId && input.tvRageId > 0) {
      tmdbSeriesId = await lookupTmdbBySource(String(input.tvRageId), "tvrage_id");
    }
    if (tmdbSeriesId === null) return null;

    const extResponse = await fetchWithRetry(
      getApiUrl(`/tv/${tmdbSeriesId}/external_ids`),
      { headers },
      { requestBudget: budget }
    );
    if (!extResponse.ok) {
      void extResponse.body?.cancel().catch(() => {});
      return null;
    }
    const externalIds = tmdbExternalIdsSchema.parse(
      await readBoundedProviderJson(extResponse, deadline, 64 * 1024)
    );
    return externalIds.tvdb_id ?? null;
  } catch (error) {
    if (error instanceof FetchBudgetError) throw error;
    logger.warn("TMDB", "External TV ID resolution failed", describeError(error));
    return null;
  }
}
