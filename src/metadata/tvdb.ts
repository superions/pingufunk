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
import { getSettings } from "@/lib/settings";
import { createProcessSingleton } from "@/lib/process-singleton";
import { describeError, logger } from "@/lib/logger";
import { buildTvdbLoginPayload } from "@/lib/tvdb-auth";
import type { TvdbData, TvdbEpisode, TvdbAlias } from "@/types";
import { createHash } from "node:crypto";
import { z } from "zod";

const TVDB_API_URL = "https://api4.thetvdb.com/v4";
const MAX_TVDB_EPISODE_PAGES = 50;
const GERMAN_LANGUAGE_CODES = new Set(["deu", "ger", "de"]);

// Token management shared across Next.js server chunks.
const tvdbTokenState = createProcessSingleton<{
  cachedToken: string | null;
  tokenExpiry: Date | null;
  tokenCredentialHash: string | null;
}>("metadata.tvdbToken", () => ({
  cachedToken: null,
  tokenExpiry: null,
  tokenCredentialHash: null,
}));

function clearTvdbTokenMemoryCache(): void {
  tvdbTokenState.cachedToken = null;
  tvdbTokenState.tokenExpiry = null;
  tvdbTokenState.tokenCredentialHash = null;
}

async function getToken(budget?: RequestBudgetLike): Promise<string | null> {
  const settings = await getSettings(["api.tvdb.key", "api.tvdb.pin"]);
  const apiKey = settings["api.tvdb.key"];
  const pin = settings["api.tvdb.pin"];
  const payload = buildTvdbLoginPayload(apiKey, pin);
  if (!payload) {
    logger.error("TVDB", "TVDB API key not configured in settings");
    return null;
  }
  const credentialHash = createHash("sha256")
    .update(JSON.stringify([apiKey, pin]))
    .digest("hex");
  if (credentialHash !== tvdbTokenState.tokenCredentialHash) clearTvdbTokenMemoryCache();
  if (
    tvdbTokenState.cachedToken &&
    tvdbTokenState.tokenExpiry &&
    new Date() < tvdbTokenState.tokenExpiry
  ) {
    return tvdbTokenState.cachedToken;
  }

  return refreshToken(payload, credentialHash, budget);
}

async function refreshToken(
  payload: ReturnType<typeof buildTvdbLoginPayload>,
  credentialHash: string,
  budget?: RequestBudgetLike
): Promise<string | null> {
  if (!payload) return null;
  try {
    const response = await fetchWithRetry(
      `${TVDB_API_URL}/login`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      { requestBudget: budget }
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ProviderResponseError();
    }
    const data = z
      .object({
        status: z.string(),
        data: z.object({ token: z.string().min(1).max(8192) }).optional(),
      })
      .parse(
        await readBoundedProviderJson(
          response,
          budget?.deadlineAt ?? Date.now() + 15_000,
          64 * 1024
        )
      );

    if (data.status === "success" && data.data?.token) {
      const token = data.data.token;
      const expiry = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

      // Legacy DB token rows are left intact for migration but never reused.
      tvdbTokenState.cachedToken = token;
      tvdbTokenState.tokenExpiry = expiry;
      tvdbTokenState.tokenCredentialHash = credentialHash;

      return token;
    }

    throw new ProviderResponseError();
  } catch (error) {
    if (error instanceof FetchBudgetError) throw error;
    logger.error("TVDB", "Error refreshing TVDB token", describeError(error));
    if (budget) throw new ProviderResponseError();
    return null;
  }
}

export async function getShowInfoByTvdbId(
  tvdbId: number,
  budget?: RequestBudgetLike
): Promise<TvdbData | null> {
  // Guard against undefined/null tvdbId
  if (tvdbId === undefined || tvdbId === null) {
    return null;
  }

  const settings = await getSettings(["api.tvdb.key", "api.tvdb.pin"]);
  if (!buildTvdbLoginPayload(settings["api.tvdb.key"], settings["api.tvdb.pin"])) return null;
  const cacheKey = metadataCacheKey("tvdb-series", tvdbId, [
    settings["api.tvdb.key"],
    settings["api.tvdb.pin"],
  ]);
  const cached = tvdbCache.get(cacheKey);
  if (cached && "episodes" in cached) {
    return cached;
  }

  if (hasMetadataMiss(cacheKey)) return null;

  // Explicit callers retain their own deadline rather than joining another request.
  if (budget) return fetchAndCacheSeriesData(tvdbId, cacheKey, budget);
  return coalesceMetadata(cacheKey, () => fetchAndCacheSeriesData(tvdbId, cacheKey)).catch(
    () => null
  );
}

const tvdbEpisodeEntrySchema = z.object({
  name: z.string().nullable().optional(),
  aired: z.string().nullable().optional(),
  runtime: z.number().finite().nonnegative().nullable().optional(),
  seasonNumber: z.number().int().nonnegative(),
  number: z.number().int().nonnegative(),
  absoluteNumber: z.number().int().nonnegative().nullable().optional(),
});

type RawTvdbEpisode = z.infer<typeof tvdbEpisodeEntrySchema>;

const seriesResponseSchema = z.object({
  status: z.literal("success"),
  data: z.object({
    id: z.number().int().positive(),
    name: z.string().min(1).max(500),
    originalLanguage: z.string().max(16).nullish(),
    nameTranslations: z.union([z.record(z.string(), z.string()), z.array(z.string())]).nullish(),
    aliases: z
      .array(z.object({ language: z.string(), name: z.string().max(500) }))
      .max(1000)
      .nullish(),
    episodes: z.array(tvdbEpisodeEntrySchema).max(100_000).nullish(),
  }),
});

const seriesTranslationResponseSchema = z.object({
  status: z.literal("success"),
  data: z
    .object({
      name: z.string().max(500).nullish(),
    })
    .nullish(),
});

const paginatedEpisodesResponseSchema = z.object({
  status: z.literal("success"),
  data: z.object({
    episodes: z.array(tvdbEpisodeEntrySchema).max(10_000).nullish(),
  }),
  links: z
    .object({
      next: z.string().nullable().optional(),
    })
    .nullish(),
});

function parseAiredDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function mapRawTvdbEpisodes(
  rawEpisodes: readonly RawTvdbEpisode[],
  localizedGerman: boolean
): TvdbEpisode[] {
  const seenCoordinates = new Set<string>();
  const mapped: TvdbEpisode[] = [];
  for (const ep of rawEpisodes) {
    const coordinate = `${ep.seasonNumber}:${ep.number}`;
    if (seenCoordinates.has(coordinate)) continue;
    seenCoordinates.add(coordinate);
    const trimmedName = ep.name?.trim() ?? "";
    const absoluteNumber =
      typeof ep.absoluteNumber === "number" &&
      Number.isSafeInteger(ep.absoluteNumber) &&
      ep.absoluteNumber > 0
        ? ep.absoluteNumber
        : null;
    mapped.push({
      name: trimmedName,
      ...(localizedGerman && trimmedName ? { nameLanguage: "de" as const } : {}),
      aired: parseAiredDate(ep.aired),
      runtime: ep.runtime || null,
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.number,
      ...(absoluteNumber !== null ? { absoluteNumber } : {}),
    });
  }
  return mapped;
}

/**
 * Fetch the German series title from TVDB v4 `/series/{id}/translations/deu`.
 * TVDB v4 returns `nameTranslations` on `/extended` as an array of language codes (`["deu", ...]`),
 * not a map, so querying the translation endpoint is required for localized series names.
 */
async function fetchGermanSeriesName(
  tvdbId: number,
  series: z.infer<typeof seriesResponseSchema>["data"],
  token: string,
  budget?: RequestBudgetLike
): Promise<string | null> {
  if (series.nameTranslations && !Array.isArray(series.nameTranslations)) {
    const mapped = series.nameTranslations.deu?.trim();
    if (mapped) return mapped;
  }

  const shouldQueryDeu =
    series.nameTranslations == null ||
    (Array.isArray(series.nameTranslations) &&
      series.nameTranslations.some((lang) => lang.toLowerCase() === "deu"));

  if (shouldQueryDeu) {
    try {
      const response = await fetchWithRetry(
        `${TVDB_API_URL}/series/${tvdbId}/translations/deu`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
        },
        { requestBudget: budget }
      );
      if (response.status === 404) {
        void response.body?.cancel().catch(() => {});
      } else if (response.ok) {
        const parsed = seriesTranslationResponseSchema.parse(
          await readBoundedProviderJson(
            response,
            budget?.deadlineAt ?? Date.now() + 15_000,
            256 * 1024
          )
        );
        const translated = parsed.data?.name?.trim();
        if (translated) return translated;
      } else {
        void response.body?.cancel().catch(() => {});
        logger.warn("TVDB", `German series translation request returned ${response.status}`, {
          tvdbId,
        });
      }
    } catch (error) {
      if (error instanceof FetchBudgetError) throw error;
      logger.warn("TVDB", "Failed to load German series translation", describeError(error));
    }
  }

  if (series.originalLanguage && GERMAN_LANGUAGE_CODES.has(series.originalLanguage.toLowerCase())) {
    return series.name;
  }
  return null;
}

async function fetchEpisodePages(
  tvdbId: number,
  token: string,
  languageSuffix: "/deu" | "",
  budget?: RequestBudgetLike
): Promise<{ status: "ok"; episodes: RawTvdbEpisode[] } | { status: "not_found" }> {
  const collected: RawTvdbEpisode[] = [];
  for (let page = 0; page < MAX_TVDB_EPISODE_PAGES; page++) {
    const response = await fetchWithRetry(
      `${TVDB_API_URL}/series/${tvdbId}/episodes/default${languageSuffix}?page=${page}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      },
      { requestBudget: budget }
    );
    if (response.status === 404) {
      void response.body?.cancel().catch(() => {});
      if (page === 0) return { status: "not_found" };
      break;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ProviderResponseError();
    }
    const parsed = paginatedEpisodesResponseSchema.parse(
      await readBoundedProviderJson(
        response,
        budget?.deadlineAt ?? Date.now() + 15_000,
        8 * 1024 * 1024
      )
    );
    const pageEpisodes = parsed.data.episodes ?? [];
    if (pageEpisodes.length === 0) break;
    collected.push(...pageEpisodes);
    if (!parsed.links?.next) break;
  }
  return { status: "ok", episodes: collected };
}

async function fetchPaginatedEpisodes(
  tvdbId: number,
  token: string,
  inlineFallback: readonly RawTvdbEpisode[] | null | undefined,
  budget?: RequestBudgetLike
): Promise<{ episodes: TvdbEpisode[]; localizedGerman: boolean }> {
  let germanResult: { status: "ok"; episodes: RawTvdbEpisode[] } | { status: "not_found" } = {
    status: "not_found",
  };
  try {
    germanResult = await fetchEpisodePages(tvdbId, token, "/deu", budget);
  } catch (error) {
    if (error instanceof FetchBudgetError) throw error;
    logger.warn(
      "TVDB",
      "German paginated episode lookup failed; falling back to default language",
      describeError(error)
    );
  }

  if (germanResult.status === "ok" && germanResult.episodes.length > 0) {
    const hasGermanNames = germanResult.episodes.some((ep) => Boolean(ep.name?.trim()));
    if (hasGermanNames) {
      return {
        episodes: mapRawTvdbEpisodes(germanResult.episodes, true),
        localizedGerman: true,
      };
    }
  }

  const defaultResult = await fetchEpisodePages(tvdbId, token, "", budget);
  if (defaultResult.status === "ok" && defaultResult.episodes.length > 0) {
    return {
      episodes: mapRawTvdbEpisodes(defaultResult.episodes, false),
      localizedGerman: false,
    };
  }

  // Fallback for minimal responses or shows without default episode order pages.
  if (inlineFallback && inlineFallback.length > 0) {
    return {
      episodes: mapRawTvdbEpisodes(inlineFallback, false),
      localizedGerman: false,
    };
  }
  return { episodes: [], localizedGerman: false };
}

async function fetchAndCacheSeriesData(
  tvdbId: number,
  cacheKey: string,
  budget?: RequestBudgetLike
): Promise<TvdbData | null> {
  const token = await getToken(budget);
  if (!token) {
    return null;
  }

  try {
    const response = await fetchWithRetry(
      `${TVDB_API_URL}/series/${tvdbId}/extended?short=true`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      },
      { requestBudget: budget }
    );

    if (response.status === 404) {
      void response.body?.cancel().catch(() => {});
      cacheMetadataMiss(cacheKey);
      return null;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ProviderResponseError();
    }
    const data = seriesResponseSchema.parse(
      await readBoundedProviderJson(
        response,
        budget?.deadlineAt ?? Date.now() + 15_000,
        8 * 1024 * 1024
      )
    );

    const series = data.data;
    if (series.id !== tvdbId) throw new ProviderResponseError();

    const germanName = await fetchGermanSeriesName(tvdbId, series, token, budget);
    const { episodes, localizedGerman } = await fetchPaginatedEpisodes(
      tvdbId,
      token,
      series.episodes,
      budget
    );

    const seenAliases = new Set(
      [series.name, germanName]
        .filter((v): v is string => Boolean(v))
        .map((v) => v.normalize("NFC").trim().toLocaleLowerCase("de-DE"))
    );
    const germanAliases: TvdbAlias[] = [];
    for (const alias of series.aliases ?? []) {
      if (!GERMAN_LANGUAGE_CODES.has(alias.language.toLowerCase())) continue;
      const trimmed = alias.name.trim();
      const normalized = trimmed.normalize("NFC").toLocaleLowerCase("de-DE");
      if (!trimmed || seenAliases.has(normalized)) continue;
      seenAliases.add(normalized);
      germanAliases.push({ language: "deu", name: trimmed });
    }

    const tvdbData: TvdbData = {
      id: tvdbId,
      name: series.name,
      germanName,
      aliases: germanAliases,
      ...(localizedGerman ? { episodeNameLanguage: "de" as const } : {}),
      episodes,
    };

    tvdbCache.set(cacheKey, tvdbData);

    return tvdbData;
  } catch (error) {
    if (error instanceof FetchBudgetError) throw error;
    logger.error("TVDB", "Error fetching TVDB data", describeError(error));
    if (budget) throw new ProviderResponseError();
    return null;
  }
}

const tvdbRemoteIdSearchSchema = z.object({
  status: z.string(),
  data: z
    .array(
      z.object({
        series: z
          .object({
            id: z.coerce.number().int().positive(),
          })
          .nullable()
          .optional(),
      })
    )
    .max(50)
    .optional(),
});

/**
 * Resolve a TVDB series ID from an external remote identifier (`tt...` IMDB ID, TMDB ID, etc.)
 * via TVDB v4 `/search/remoteid/{id}` without requiring Sonarr.
 */
export async function findTvdbIdByRemoteId(
  remoteId: string,
  budget?: RequestBudgetLike
): Promise<number | null> {
  const trimmed = remoteId.trim();
  if (!trimmed || trimmed.length > 64) return null;
  try {
    const token = await getToken(budget);
    if (!token) return null;
    const response = await fetchWithRetry(
      `${TVDB_API_URL}/search/remoteid/${encodeURIComponent(trimmed)}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      },
      { requestBudget: budget }
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const payload = tvdbRemoteIdSearchSchema.parse(
      await readBoundedProviderJson(response, budget?.deadlineAt ?? Date.now() + 15_000, 256 * 1024)
    );
    for (const entry of payload.data ?? []) {
      if (entry.series?.id && Number.isSafeInteger(entry.series.id) && entry.series.id > 0) {
        return entry.series.id;
      }
    }
    return null;
  } catch (error) {
    if (error instanceof FetchBudgetError) throw error;
    logger.warn("TVDB", "Remote ID lookup failed", describeError(error));
    return null;
  }
}
