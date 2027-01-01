import { LRUCache } from "lru-cache";
import {
  cacheMetadataMiss,
  coalesceMetadata,
  hasMetadataMiss,
  metadataCacheKey,
  tvdbCache,
} from "@/lib/cache";
import { createSubBudget, FetchBudgetError, fetchWithRetry } from "@/lib/fetch-retry";
import type { RequestBudgetLike } from "@/types/budget";
import { ProviderResponseError, readBoundedProviderJson } from "@/lib/bounded-provider-json";
import { getSettings } from "@/lib/settings";
import { createProcessSingleton } from "@/lib/process-singleton";
import { describeError, logger } from "@/lib/logger";
import { buildTvdbLoginPayload } from "@/lib/tvdb-auth";
import { markIncompleteSeriesMetadata } from "@/metadata/partial-marker";
import type { TvdbData, TvdbEpisode, TvdbAlias } from "@/types";
import { createHash } from "node:crypto";
import { z } from "zod";

const TVDB_API_URL = "https://api4.thetvdb.com/v4";
const MAX_TVDB_EPISODE_PAGES = 10;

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

const tvdbRemoteIdCache = createProcessSingleton(
  "metadata.tvdbRemoteIdCache",
  () => new LRUCache<string, number>({ max: 512, ttl: 600_000 })
);

const MAX_INT32_ID = 2_147_483_647;

const tvdbRemoteIdSchema = z.object({
  data: z
    .array(
      z.object({
        series: z.object({ id: z.number().int().positive().max(MAX_INT32_ID) }).nullish(),
      })
    )
    .max(20)
    .optional(),
});

/** Resolve a TVDB series ID from an IMDb ID (`tt...`) via TVDB v4 `/search/remoteid/{id}`. */
export async function resolveTvdbIdByRemoteId(
  imdbId: string,
  budget?: RequestBudgetLike
): Promise<number | null> {
  const normalized = imdbId.trim().toLowerCase();
  if (!/^tt\d{7,10}$/.test(normalized)) return null;
  const settings = await getSettings(["api.tvdb.key", "api.tvdb.pin"]);
  if (!buildTvdbLoginPayload(settings["api.tvdb.key"], settings["api.tvdb.pin"])) return null;
  const cacheKey = metadataCacheKey("tvdb-remoteid", normalized, [
    settings["api.tvdb.key"],
    settings["api.tvdb.pin"],
  ]);
  const cached = tvdbRemoteIdCache.get(cacheKey);
  if (cached !== undefined) return cached;
  if (hasMetadataMiss(cacheKey)) return null;

  try {
    const token = await getToken(budget);
    if (!token) return null;
    const response = await fetchWithRetry(
      `${TVDB_API_URL}/search/remoteid/${encodeURIComponent(normalized)}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
      { requestBudget: budget, maxRetries: 0 }
    );
    if (response.status === 404) {
      void response.body?.cancel().catch(() => {});
      cacheMetadataMiss(cacheKey);
      return null;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const parsed = tvdbRemoteIdSchema.safeParse(
      await readBoundedProviderJson(response, budget?.deadlineAt ?? Date.now() + 10_000, 128 * 1024)
    );
    if (!parsed.success) return null;
    const id = parsed.data.data?.find((entry) => entry.series?.id)?.series?.id ?? null;
    if (id !== null) {
      tvdbRemoteIdCache.set(cacheKey, id);
    } else {
      cacheMetadataMiss(cacheKey);
    }
    return id;
  } catch (error) {
    if (error instanceof FetchBudgetError) throw error;
    logger.warn("TVDB", "External remote-id lookup failed", describeError(error));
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

const tvdbEpisodeSchema = z.object({
  name: z.string().nullable().optional(),
  aired: z.string().nullable().optional(),
  runtime: z.number().finite().nonnegative().nullable().optional(),
  seasonNumber: z.number().int().nonnegative(),
  number: z.number().int().nonnegative(),
});

const seriesResponseSchema = z.object({
  status: z.literal("success"),
  data: z.object({
    id: z.number().int().positive(),
    name: z.string().min(1).max(500),
    nameTranslations: z.union([z.record(z.string(), z.string()), z.array(z.string())]).nullish(),
    aliases: z
      .array(z.object({ language: z.string(), name: z.string().max(500) }))
      .max(1000)
      .nullish(),
    episodes: z.array(tvdbEpisodeSchema).max(100_000).nullish(),
  }),
});

const tvdbTranslationResponseSchema = z.object({
  status: z.literal("success"),
  data: z.object({
    name: z.string().max(500).nullable().optional(),
  }),
});

const tvdbEpisodesPageResponseSchema = z.object({
  status: z.literal("success"),
  data: z.object({
    episodes: z.array(tvdbEpisodeSchema).max(20_000).nullish(),
  }),
  links: z
    .object({
      next: z.string().nullable().optional(),
    })
    .nullish(),
});

function parseEpisodeAired(aired: string | null | undefined): Date | null {
  if (!aired) return null;
  const parsed = new Date(aired);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

/**
 * Fetch German series title from TVDB v4 `/series/{id}/translations/deu` because `/extended`
 * returns `nameTranslations` as a list of language codes (`["eng","deu"]`), not a map.
 */
async function fetchTvdbGermanSeriesName(
  tvdbId: number,
  token: string,
  budget?: RequestBudgetLike
): Promise<{ name: string | null; complete: boolean }> {
  try {
    const response = await fetchWithRetry(
      `${TVDB_API_URL}/series/${tvdbId}/translations/deu`,
      { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
      { requestBudget: budget, maxRetries: 1 }
    );
    if (response.status === 404) {
      void response.body?.cancel().catch(() => {});
      return { name: null, complete: true };
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { name: null, complete: false };
    }
    const parsed = tvdbTranslationResponseSchema.parse(
      await readBoundedProviderJson(response, budget?.deadlineAt ?? Date.now() + 15_000, 64 * 1024)
    );
    const name = parsed.data.name?.trim();
    return { name: name || null, complete: true };
  } catch (error) {
    logger.warn("TVDB", `Optional German series translation failed for TVDB ${tvdbId}`, {
      ...describeError(error),
    });
    return { name: null, complete: false };
  }
}

/**
 * Paginate TVDB v4 `/series/{id}/episodes/default/deu?page=N`.
 * Bounds optional requests so untranslated multi-page series never starve TMDB/search budgets,
 * and signals `complete: false` on transient errors or truncation so partial data is never cached.
 */
async function fetchTvdbGermanEpisodes(
  tvdbId: number,
  token: string,
  hasDeclaredGermanName: boolean,
  budget?: RequestBudgetLike
): Promise<{ episodes: Array<z.infer<typeof tvdbEpisodeSchema>>; complete: boolean }> {
  const collected: Array<z.infer<typeof tvdbEpisodeSchema>> = [];
  let pageBudget: RequestBudgetLike | undefined = budget;
  if (budget) {
    const remainingMs = budget.deadlineAt - Date.now();
    // Reserve headroom for potential TMDB localization fallback and downstream search calls.
    const availableAttempts = Math.min(MAX_TVDB_EPISODE_PAGES, budget.remainingAttempts - 3);
    if (availableAttempts < 1 || remainingMs <= 2_500) {
      return { episodes: collected, complete: false };
    }
    pageBudget = createSubBudget(budget, availableAttempts, Math.min(10_000, remainingMs - 2_000));
  }

  let complete = true;
  for (let page = 0; page < MAX_TVDB_EPISODE_PAGES; page++) {
    try {
      const response = await fetchWithRetry(
        `${TVDB_API_URL}/series/${tvdbId}/episodes/default/deu?page=${page}`,
        { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
        { requestBudget: pageBudget, maxRetries: 1 }
      );
      if (response.status === 404) {
        void response.body?.cancel().catch(() => {});
        complete = page === 0;
        break;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        complete = false;
        break;
      }
      const parsed = tvdbEpisodesPageResponseSchema.parse(
        await readBoundedProviderJson(
          response,
          pageBudget?.deadlineAt ?? Date.now() + 15_000,
          4 * 1024 * 1024
        )
      );
      const pageEpisodes = parsed.data.episodes ?? [];
      if (pageEpisodes.length === 0) break;
      collected.push(...pageEpisodes);

      // Avoid burning up to 10 pages on untranslated English-only multi-page series.
      if (page === 0 && !hasDeclaredGermanName && pageEpisodes.every((ep) => !ep.name?.trim())) {
        break;
      }
      if (!parsed.links?.next) break;
      if (page === MAX_TVDB_EPISODE_PAGES - 1) {
        complete = false;
      }
    } catch (error) {
      complete = false;
      logger.warn("TVDB", `Optional German episode page ${page} failed for TVDB ${tvdbId}`, {
        ...describeError(error),
      });
      break;
    }
  }
  return { episodes: collected, complete };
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
      `${TVDB_API_URL}/series/${tvdbId}/extended?meta=episodes&short=true`,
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

    // Extract German series name: map form (legacy/synthetic) or TVDB v4 `/translations/deu`.
    let germanName = series.name;
    let localizationComplete = true;
    const hasDeclaredGermanName =
      Array.isArray(series.nameTranslations) && series.nameTranslations.includes("deu");
    if (series.nameTranslations && !Array.isArray(series.nameTranslations)) {
      germanName = series.nameTranslations.deu?.trim() || series.name;
    } else if (hasDeclaredGermanName) {
      const translated = await fetchTvdbGermanSeriesName(tvdbId, token, budget);
      if (translated.name) germanName = translated.name;
      if (!translated.complete) localizationComplete = false;
    }

    // Extract German aliases (deduped)
    const rawAliases = series.aliases || [];
    const seenAliases = new Set(
      [series.name, germanName].map((value) => value.trim().toLocaleLowerCase("de-DE"))
    );
    const germanAliases: TvdbAlias[] = [];
    for (const alias of rawAliases) {
      if (alias.language !== "deu") continue;
      const trimmed = alias.name.trim();
      const key = trimmed.toLocaleLowerCase("de-DE");
      if (!trimmed || seenAliases.has(key)) continue;
      seenAliases.add(key);
      germanAliases.push({ language: alias.language, name: trimmed });
    }

    // Fetch paginated German episode translations and overlay onto default episodes so
    // untranslated episodes still fall back cleanly to default names while keeping alternate names.
    const defaultEpisodes = series.episodes || [];
    const germanEpisodeResult = await fetchTvdbGermanEpisodes(
      tvdbId,
      token,
      hasDeclaredGermanName,
      budget
    );
    if (!germanEpisodeResult.complete) localizationComplete = false;

    const byCoordinate = new Map<string, TvdbEpisode>();
    for (const ep of defaultEpisodes) {
      byCoordinate.set(`${ep.seasonNumber}:${ep.number}`, {
        name: ep.name?.trim() || "",
        aired: parseEpisodeAired(ep.aired),
        runtime: ep.runtime || null,
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.number,
      });
    }

    for (const dep of germanEpisodeResult.episodes) {
      const coord = `${dep.seasonNumber}:${dep.number}`;
      const germanEpName = dep.name?.trim() || "";
      const existing = byCoordinate.get(coord);
      if (existing) {
        if (germanEpName) {
          const prevName = existing.name.trim();
          const alternateNames =
            prevName &&
            prevName.toLocaleLowerCase("de-DE") !== germanEpName.toLocaleLowerCase("de-DE")
              ? [...new Set([...(existing.alternateNames ?? []), prevName])]
              : existing.alternateNames;
          byCoordinate.set(coord, {
            ...existing,
            name: germanEpName,
            nameLanguage: "de",
            ...(alternateNames && alternateNames.length > 0 ? { alternateNames } : {}),
            aired: existing.aired ?? parseEpisodeAired(dep.aired),
            runtime: existing.runtime ?? (dep.runtime || null),
          });
        }
      } else {
        byCoordinate.set(coord, {
          name: germanEpName,
          ...(germanEpName ? { nameLanguage: "de" as const } : {}),
          aired: parseEpisodeAired(dep.aired),
          runtime: dep.runtime || null,
          seasonNumber: dep.seasonNumber,
          episodeNumber: dep.number,
        });
      }
    }

    const episodes = [...byCoordinate.values()].sort(
      (a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber
    );
    const germanEpisodeCount = episodes.filter((ep) => ep.nameLanguage === "de").length;
    const predominantlyGerman =
      episodes.length > 0 && germanEpisodeCount > 0 && germanEpisodeCount * 2 >= episodes.length;

    const tvdbData: TvdbData = {
      id: tvdbId,
      name: series.name,
      germanName,
      aliases: germanAliases,
      ...(predominantlyGerman ? { episodeNameLanguage: "de" as const } : {}),
      episodes,
    };

    if (localizationComplete) {
      tvdbCache.set(cacheKey, tvdbData);
    } else {
      markIncompleteSeriesMetadata(tvdbData);
    }

    return tvdbData;
  } catch (error) {
    if (error instanceof FetchBudgetError) throw error;
    logger.error("TVDB", "Error fetching TVDB data", describeError(error));
    if (budget) throw new ProviderResponseError();
    return null;
  }
}
