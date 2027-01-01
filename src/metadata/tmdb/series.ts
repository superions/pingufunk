import { LRUCache } from "lru-cache";
import { z } from "zod";
import {
  cacheMetadataMiss,
  coalesceMetadata,
  hasMetadataMiss,
  metadataCacheKey,
  tvdbCache,
} from "@/lib/cache";
import { createProcessSingleton } from "@/lib/process-singleton";
import { FetchBudgetError, fetchWithRetry } from "@/lib/fetch-retry";
import type { RequestBudgetLike } from "@/types/budget";
import { ProviderResponseError, readBoundedProviderJson } from "@/lib/bounded-provider-json";
import { describeError, logger } from "@/lib/logger";
import { markIncompleteSeriesMetadata } from "@/metadata/partial-marker";
import type { TvdbAlias, TvdbData, TvdbEpisode } from "@/types";
import {
  getTmdbApiKey as getApiKey,
  getTmdbApiUrl as getApiUrl,
  getTmdbAuthHeaders as getAuthHeaders,
} from "./client";

const DACH_COUNTRY_CODES = new Set(["DE", "AT", "CH"]);
// TMDB v3 `append_to_response` supports up to 20 sub-requests per call, allowing 55+ season
// long-runners (Tatort, Polizeiruf 110, Der Alte) to load in 3 requests instead of exhausting budget.
const TMDB_APPEND_SEASONS_BATCH_SIZE = 20;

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

type TmdbSeriesDetails = z.infer<typeof tmdbSeriesDetailsSchema>;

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

  const episodesByCoord = new Map<string, TvdbEpisode>();
  const uniqueSeasons = [...new Set(details.seasons.map((s) => s.season_number))];
  const hasSeasonZero = uniqueSeasons.includes(0);
  // Fetch newest regular seasons first so degraded partial responses never keep only 1970s
  // seasons while dropping current years; final episodes are sorted ascending.
  const regularSeasons = uniqueSeasons.filter((n) => n > 0).sort((a, b) => b - a);
  const orderedSeasons = hasSeasonZero ? [...regularSeasons, 0] : regularSeasons;
  let loadedRegularSeasons = 0;
  let sawFatalError = false;
  let sawIncompleteRegularSeason = false;
  let budgetExhaustedError: FetchBudgetError | null = null;

  const appendSeasonEpisodes = (seasonNumber: number, payload: unknown): void => {
    const parsed = tmdbSeasonPayloadSchema.parse(payload);
    for (const ep of parsed.episodes) {
      if (ep.season_number !== seasonNumber) throw new ProviderResponseError();
      const parsedAirDate = ep.air_date ? new Date(ep.air_date) : null;
      episodesByCoord.set(`${ep.season_number}:${ep.episode_number}`, {
        name: ep.name || "",
        nameLanguage: "de",
        aired: parsedAirDate && Number.isFinite(parsedAirDate.getTime()) ? parsedAirDate : null,
        runtime: ep.runtime || null,
        seasonNumber: ep.season_number,
        episodeNumber: ep.episode_number,
      });
    }
    if (seasonNumber > 0) loadedRegularSeasons++;
  };

  const fetchSingleSeason = async (seasonNumber: number): Promise<void> => {
    const seasonUrl = getApiUrl(`/tv/${tmdbId}/season/${seasonNumber}?language=de-DE`);
    const seasonResponse = await fetchWithRetry(seasonUrl, { headers }, { requestBudget: budget });
    if (seasonResponse.status === 404 && seasonNumber === 0) {
      void seasonResponse.body?.cancel().catch(() => {});
      return;
    }
    if (!seasonResponse.ok) {
      void seasonResponse.body?.cancel().catch(() => {});
      throw new ProviderResponseError();
    }
    const raw = await readBoundedProviderJson(
      seasonResponse,
      budget?.deadlineAt ?? Date.now() + 15_000,
      5 * 1024 * 1024
    );
    if (seasonNumber === 0) {
      try {
        appendSeasonEpisodes(0, raw);
      } catch (error) {
        logger.warn("TMDB", `Ignoring malformed Season 0 specials payload for "${details.name}"`, {
          ...describeError(error),
        });
      }
      return;
    }
    appendSeasonEpisodes(seasonNumber, raw);
  };

  const fetchSeasonChunk = async (seasonNumbers: number[], splitDepth = 0): Promise<void> => {
    if (seasonNumbers.length === 0) return;
    if (seasonNumbers.length === 1) {
      await fetchSingleSeason(seasonNumbers[0]);
      return;
    }

    const appendList = seasonNumbers.map((n) => `season/${n}`).join(",");
    const batchUrl = getApiUrl(`/tv/${tmdbId}?language=de-DE&append_to_response=${appendList}`);
    let batchBody: Record<string, unknown>;
    let jsonPayloadResponse = false;
    try {
      const batchResponse = await fetchWithRetry(batchUrl, { headers }, { requestBudget: budget });
      if (!batchResponse.ok) {
        void batchResponse.body?.cancel().catch(() => {});
        throw new ProviderResponseError();
      }
      const contentType = batchResponse.headers.get("content-type");
      jsonPayloadResponse = !contentType || contentType.toLowerCase().includes("json");
      batchBody = (await readBoundedProviderJson(
        batchResponse,
        budget?.deadlineAt ?? Date.now() + 15_000,
        12 * 1024 * 1024
      )) as Record<string, unknown>;
    } catch (error) {
      // Split oversized multi-season HTTP 200 JSON payloads (e.g. >12 MiB daily soaps) up to
      // 2 levels without bisecting HTTP 5xx outages, HTML error pages, or identity mismatches.
      if (
        jsonPayloadResponse &&
        splitDepth < 2 &&
        !(error instanceof FetchBudgetError) &&
        seasonNumbers.length >= 2 &&
        (!budget || budget.remainingAttempts >= 2)
      ) {
        const mid = Math.ceil(seasonNumbers.length / 2);
        await fetchSeasonChunk(seasonNumbers.slice(0, mid), splitDepth + 1);
        await fetchSeasonChunk(seasonNumbers.slice(mid), splitDepth + 1);
        return;
      }
      throw error;
    }

    if (!batchBody || typeof batchBody !== "object" || batchBody.id !== tmdbId) {
      throw new ProviderResponseError();
    }

    const matchedAnyKey = seasonNumbers.some((n) => `season/${n}` in batchBody);
    if (!matchedAnyKey) {
      // Compatibility fallback if an endpoint/proxy omitted `append_to_response` season keys.
      for (const seasonNumber of seasonNumbers) {
        await fetchSingleSeason(seasonNumber);
      }
      return;
    }

    for (const seasonNumber of seasonNumbers) {
      const payload = batchBody[`season/${seasonNumber}`];
      if (payload === undefined || payload === null) {
        if (seasonNumber === 0) continue;
        // Missing regular season in a batched response must fall back explicitly, never drop silently.
        await fetchSingleSeason(seasonNumber);
        continue;
      }
      if (seasonNumber === 0) {
        // Isolate optional Season 0 Specials parsing so a malformed special never wipes regular seasons.
        try {
          appendSeasonEpisodes(0, payload);
        } catch (error) {
          logger.warn(
            "TMDB",
            `Ignoring malformed Season 0 specials payload in batch for "${details.name}"`,
            describeError(error)
          );
        }
        continue;
      }
      appendSeasonEpisodes(seasonNumber, payload);
    }
  };

  for (let i = 0; i < orderedSeasons.length; i += TMDB_APPEND_SEASONS_BATCH_SIZE) {
    const chunk = orderedSeasons.slice(i, i + TMDB_APPEND_SEASONS_BATCH_SIZE);
    try {
      await fetchSeasonChunk(chunk);
    } catch (error) {
      if (chunk.some((n) => n > 0)) sawIncompleteRegularSeason = true;
      if (error instanceof FetchBudgetError) {
        budgetExhaustedError = error;
        logger.warn(
          "TMDB",
          `Season batch budget exhausted after ${loadedRegularSeasons}/${regularSeasons.length} regular seasons for "${details.name}"`
        );
        break;
      }
      sawFatalError = true;
      logger.warn("TMDB", `Error fetching season batch [${chunk.join(",")}]`, describeError(error));
    }
  }

  // Fail closed when 0 regular seasons loaded for a show with regular seasons, or on a failed Season-0-only show.
  if (
    (regularSeasons.length > 0 && loadedRegularSeasons === 0) ||
    (regularSeasons.length === 0 &&
      hasSeasonZero &&
      (sawFatalError || budgetExhaustedError !== null))
  ) {
    if (budgetExhaustedError) throw budgetExhaustedError;
    if (budget) throw new ProviderResponseError();
    return null;
  }

  const episodes = [...episodesByCoord.values()].sort(
    (a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber
  );

  logger.info("TMDB", `Loaded ${episodes.length} episodes for "${details.name}"`);

  const tvdbData: TvdbData = {
    id: tvdbId,
    name: details.name,
    germanName,
    aliases,
    episodeNameLanguage: "de",
    episodes,
  };

  const isComplete =
    !sawIncompleteRegularSeason &&
    !sawFatalError &&
    !budgetExhaustedError &&
    loadedRegularSeasons >= regularSeasons.length;
  if (isComplete) {
    tvdbCache.set(cacheKey, tvdbData);
  } else {
    markIncompleteSeriesMetadata(tvdbData);
  }

  return tvdbData;
}

const tmdbExternalTvdbCache = createProcessSingleton(
  "metadata.tmdbExternalTvdbCache",
  () => new LRUCache<string, number>({ max: 512, ttl: 600_000 })
);

const MAX_INT32_ID = 2_147_483_647;

const tmdbExternalIdsSchema = z.object({
  tvdb_id: z.number().int().positive().max(MAX_INT32_ID).nullable().optional(),
});

const tmdbFindTvSchema = z.object({
  tv_results: z
    .array(z.object({ id: z.number().int().positive().max(MAX_INT32_ID) }))
    .max(20)
    .optional(),
});

/**
 * Resolve a TVDB series ID from a TMDB series ID or IMDb ID via TMDB v3 without requiring Sonarr
 * (enables standalone Prowlarr `t=tvsearch&tmdbid=...` / `imdbid=...` requests).
 */
export async function resolveTvdbIdByExternalId(
  lookup: { tmdbId?: number | null; imdbId?: string | null },
  budget?: RequestBudgetLike
): Promise<number | null> {
  const apiKey = await getApiKey();
  if (!apiKey) return null;

  const normalizedImdb =
    lookup.imdbId && /^tt\d{7,10}$/i.test(lookup.imdbId.trim())
      ? lookup.imdbId.trim().toLowerCase()
      : null;
  const validTmdb =
    typeof lookup.tmdbId === "number" &&
    Number.isSafeInteger(lookup.tmdbId) &&
    lookup.tmdbId > 0 &&
    lookup.tmdbId <= MAX_INT32_ID
      ? lookup.tmdbId
      : null;
  if (!validTmdb && !normalizedImdb) return null;

  const cacheKey = metadataCacheKey("tmdb-ext-tvdb", [validTmdb, normalizedImdb], apiKey);
  const cached = tmdbExternalTvdbCache.get(cacheKey);
  if (cached !== undefined) return cached;
  if (hasMetadataMiss(cacheKey)) return null;

  const headers = getAuthHeaders(apiKey);
  try {
    let tmdbSeriesId = validTmdb;
    if (!tmdbSeriesId && normalizedImdb) {
      const findRes = await fetchWithRetry(
        getApiUrl(`/find/${encodeURIComponent(normalizedImdb)}?external_source=imdb_id`),
        { headers },
        { requestBudget: budget, maxRetries: 0 }
      );
      if (!findRes.ok) {
        void findRes.body?.cancel().catch(() => {});
        return null;
      }
      const parsedFind = tmdbFindTvSchema.safeParse(
        await readBoundedProviderJson(
          findRes,
          budget?.deadlineAt ?? Date.now() + 10_000,
          128 * 1024
        )
      );
      if (!parsedFind.success) return null;
      tmdbSeriesId = parsedFind.data.tv_results?.[0]?.id ?? null;
    }
    if (!tmdbSeriesId) {
      cacheMetadataMiss(cacheKey);
      return null;
    }

    const extRes = await fetchWithRetry(
      getApiUrl(`/tv/${tmdbSeriesId}/external_ids`),
      { headers },
      { requestBudget: budget, maxRetries: 0 }
    );
    if (extRes.status === 404) {
      void extRes.body?.cancel().catch(() => {});
      cacheMetadataMiss(cacheKey);
      return null;
    }
    if (!extRes.ok) {
      void extRes.body?.cancel().catch(() => {});
      return null;
    }
    const parsedExt = tmdbExternalIdsSchema.safeParse(
      await readBoundedProviderJson(extRes, budget?.deadlineAt ?? Date.now() + 10_000, 64 * 1024)
    );
    if (!parsedExt.success) return null;
    const tvdbId = parsedExt.data.tvdb_id ?? null;
    if (tvdbId !== null) {
      tmdbExternalTvdbCache.set(cacheKey, tvdbId);
    } else {
      cacheMetadataMiss(cacheKey);
    }
    return tvdbId;
  } catch (error) {
    if (error instanceof FetchBudgetError) throw error;
    logger.warn("TMDB", "External TV-ID resolution failed", describeError(error));
    return null;
  }
}
