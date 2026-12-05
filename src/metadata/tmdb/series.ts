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
import type { TvdbData, TvdbEpisode } from "@/types";
import {
  getTmdbApiKey as getApiKey,
  getTmdbApiUrl as getApiUrl,
  getTmdbAuthHeaders as getAuthHeaders,
} from "./client";

export async function getShowInfoByTvdbId(
  tvdbId: number,
  budget?: HttpRequestBudget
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
  if (budget) return fetchAndCacheSeriesData(tvdbId, apiKey, cacheKey, budget);
  return coalesceMetadata(cacheKey, () => fetchAndCacheSeriesData(tvdbId, apiKey, cacheKey)).catch(
    () => null
  );
}

async function fetchAndCacheSeriesData(
  tvdbId: number,
  apiKey: string,
  cacheKey: string,
  budget?: HttpRequestBudget
): Promise<TvdbData | null> {
  try {
    console.log(`[TMDB] Looking up TVDB ID ${tvdbId}`);
    const headers = getAuthHeaders(apiKey);
    const findUrl = getApiUrl(`/find/${tvdbId}?external_source=tvdb_id`);

    const findResponse = await fetchWithRetry(findUrl, { headers }, { requestBudget: budget });

    if (!findResponse.ok) {
      void findResponse.body?.cancel().catch(() => {});
      console.error(`[TMDB] Find request failed: ${findResponse.status}`);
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
    return await processShowData(tvdbId, findData, apiKey, cacheKey, budget);
  } catch {
    console.error("[TMDB] Error fetching data");
    if (budget) throw new ProviderResponseError();
    return null;
  }
}

async function processShowData(
  tvdbId: number,
  findData: { tv_results: Array<{ id: number; name?: string }> },
  apiKey: string,
  cacheKey: string,
  budget?: HttpRequestBudget
): Promise<TvdbData | null> {
  if (!Array.isArray(findData.tv_results)) return null;
  if (findData.tv_results.length === 0) {
    console.log(`[TMDB] No show found for TVDB ID ${tvdbId}`);
    cacheMetadataMiss(cacheKey);
    return null;
  }
  if (findData.tv_results.length !== 1) throw new ProviderResponseError();

  const tmdbShow = findData.tv_results[0];
  const tmdbId = tmdbShow.id;
  console.log(`[TMDB] Found show: "${tmdbShow.name}" (TMDB ID: ${tmdbId})`);

  const headers = getAuthHeaders(apiKey);
  const detailsUrl = getApiUrl(`/tv/${tmdbId}?append_to_response=translations`);
  const detailsResponse = await fetchWithRetry(detailsUrl, { headers }, { requestBudget: budget });

  if (!detailsResponse.ok) {
    void detailsResponse.body?.cancel().catch(() => {});
    console.error(`[TMDB] Details request failed: ${detailsResponse.status}`);
    throw new ProviderResponseError();
  }

  const details = z
    .object({
      id: z.number().int().positive(),
      name: z.string().min(1).max(500),
      original_name: z.string().max(500).optional(),
      seasons: z.array(z.object({ season_number: z.number().int().nonnegative() })).max(1000),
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
    })
    .parse(
      await readBoundedProviderJson(
        detailsResponse,
        budget?.deadlineAt ?? Date.now() + 15_000,
        5 * 1024 * 1024
      )
    );
  if (details.id !== tmdbId) throw new ProviderResponseError();

  // Prefer a real TMDB "de" translation; but when none is populated (common -
  // translations aren't always filled in), fall back to original_name rather
  // than the English-localized `name`. For German/Austrian-origin shows
  // original_name already IS the German title, and it's what actually shows
  // up in MediathekView's search index - `name` here can be a wholly
  // different English title (e.g. SOKO Kitzbühel -> "Murder in the
  // Mountains"), which then fails every downstream Mediathek/provider search.
  let germanName = details.original_name || details.name;
  if (details.translations?.translations) {
    const germanTranslation = details.translations.translations.find((t) => t.iso_639_1 === "de");
    if (germanTranslation?.data?.name) {
      germanName = germanTranslation.data.name;
    }
  }
  console.log(`[TMDB] German name: "${germanName}"`);

  const episodes: TvdbEpisode[] = [];

  for (const season of details.seasons) {
    if (season.season_number === 0) continue;

    try {
      const seasonUrl = getApiUrl(`/tv/${tmdbId}/season/${season.season_number}?language=de-DE`);
      const seasonResponse = await fetchWithRetry(
        seasonUrl,
        { headers },
        { requestBudget: budget }
      );

      if (!seasonResponse.ok) {
        void seasonResponse.body?.cancel().catch(() => {});
        throw new ProviderResponseError();
      }
      const seasonData = z
        .object({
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
        })
        .parse(
          await readBoundedProviderJson(
            seasonResponse,
            budget?.deadlineAt ?? Date.now() + 15_000,
            5 * 1024 * 1024
          )
        );

      for (const ep of seasonData.episodes) {
        if (ep.season_number !== season.season_number) throw new ProviderResponseError();
        episodes.push({
          name: ep.name || "",
          aired: ep.air_date ? new Date(ep.air_date) : null,
          runtime: ep.runtime || null,
          seasonNumber: ep.season_number,
          episodeNumber: ep.episode_number,
        });
      }
    } catch {
      console.error(`[TMDB] Error fetching season ${season.season_number}`);
      if (budget) throw new ProviderResponseError();
      return null;
    }
  }

  console.log(`[TMDB] Loaded ${episodes.length} episodes for "${details.name}"`);

  const tvdbData: TvdbData = {
    id: tvdbId,
    name: details.name,
    germanName: germanName,
    aliases: [],
    episodes: episodes,
  };

  tvdbCache.set(cacheKey, tvdbData);

  return tvdbData;
}
