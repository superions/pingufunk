import { z } from "zod";
import { LRUCache } from "lru-cache";
import { getSetting } from "@/lib/settings";
import { externalCredential } from "@/lib/credential-settings";
import { cacheContextEpoch, metadataCacheKey } from "@/lib/cache";
import { createProcessSingleton } from "@/lib/process-singleton";
import { createReadOnlyArrJsonClient } from "@/lib/read-only-arr-client";
import { configuredSetting } from "@/lib/settings-schema";
import { matchesArrTagFilter, readArrTagFilter } from "@/lib/arr-tag-filter";
import type { RequestBudgetLike } from "@/types/budget";
import { describeError, logger } from "@/lib/logger";
import type { TmdbMovieData } from "@/types";
import {
  extractArrFileMeta,
  fetchArrTagMap,
  fetchRadarrCutoffUnmetMap,
  resolveArrTagLabels,
} from "./arr-tags-cutoff";

class RadarrUnavailableError extends Error {
  constructor() {
    super("Optional movie metadata unavailable");
  }
}

const id = z.number().int().positive().max(2_147_483_647);
const imdbIdPattern = /^tt\d{7,10}$/;
const movieSchema = z.object({
  tmdbId: id,
  imdbId: z.string().trim().nullish(),
  title: z.string().trim().min(1).max(500),
  originalTitle: z.string().trim().max(500).nullish(),
  year: z.number().int().min(0).max(2200).nullish(),
  runtime: z.number().int().nonnegative().max(100_000).nullish(),
  alternateTitles: z.array(z.object({ title: z.string().trim().max(500).nullish() })).nullish(),
});

/** Only documented movie metadata; never paths, credentials or library state. */
export function parseRadarrMovie(payload: unknown): TmdbMovieData {
  const parsed = movieSchema.safeParse(payload);
  if (!parsed.success) throw new RadarrUnavailableError();
  const movie = parsed.data;
  const imdbId = movie.imdbId && imdbIdPattern.test(movie.imdbId) ? movie.imdbId : null;
  const productionYear =
    typeof movie.year === "number" && movie.year >= 1800 && movie.year <= 2200 ? movie.year : null;
  const aliases = [
    ...new Set(
      (movie.alternateTitles ?? [])
        .map((alias) => alias.title ?? "")
        .filter((title) => title.length > 0)
    ),
  ];
  return {
    tmdbId: movie.tmdbId,
    imdbId,
    title: movie.originalTitle || movie.title,
    germanTitle: movie.title,
    aliases,
    runtime: movie.runtime || null,
    productionYear,
    // Radarr provides a year, not a synthetic January 1 release date.
    releaseDate: null,
  };
}

const radarrCaches = createProcessSingleton("inventory.radarrCaches", () => ({
  cache: new LRUCache<string, { value: TmdbMovieData; expiresAt: number }>({ max: 256 }),
  inventories: new LRUCache<string, { value: TmdbMovieData[]; expiresAt: number }>({ max: 4 }),
}));
const cache = radarrCaches.cache;
const inventories = radarrCaches.inventories;

export interface RadarrLibraryMovie {
  radarrId: number;
  tmdbId: number;
  imdbId: string | null;
  title: string;
  originalTitle: string;
  aliases: string[];
  tags?: string[];
  qualityProfileId?: number | null;
  minimumAvailability?: string | null;
  isAvailable?: boolean;
  year: number | null;
  runtimeMinutes: number | null;
  monitored: boolean;
  hasFile: boolean;
  cutoffUnmet?: boolean;
  currentQuality?: string | null;
  currentLanguages?: string[];
}

const libraryRowSchema = z.object({
  id: id,
  monitored: z.boolean(),
  hasFile: z.boolean().optional(),
  isAvailable: z.boolean().optional(),
  minimumAvailability: z.string().trim().max(64).nullish(),
  qualityProfileId: z.number().int().positive().max(2_147_483_647).nullish(),
  tags: z.array(z.number().int().nonnegative().max(2_147_483_647)).max(256).nullish(),
  movieFile: z.unknown().optional(),
});

/** Read the full Radarr library (monitored, hasFile, availability, tags & cutoff state) for ArrInventory sync. */
export async function getRadarrLibrarySnapshot(
  budget: RequestBudgetLike
): Promise<RadarrLibraryMovie[]> {
  if ((await getSetting("integration.radarr.enabled")) !== "true") return [];
  try {
    const epoch = cacheContextEpoch();
    const url = await getSetting("integration.radarr.url");
    const limit = configuredSetting(
      "integration.radarr.inventoryMaxMiB",
      await getSetting("integration.radarr.inventoryMaxMiB")
    );
    const maximumBytes = Number(limit) * 1024 * 1024;
    const credential = await externalCredential("PINGUFUNK_RADARR_API_KEY");
    if (!url || !credential.configured || !credential.value) throw new RadarrUnavailableError();
    if (epoch !== cacheContextEpoch() || Date.now() >= budget.deadlineAt)
      throw new RadarrUnavailableError();
    const client = createReadOnlyArrJsonClient(url, credential.value);
    const rawPayload = await client(
      "api/v3/movie",
      undefined,
      { requestBudget: budget },
      maximumBytes
    );
    if (!Array.isArray(rawPayload)) throw new RadarrUnavailableError();
    const [tagMap, cutoffMaps] = await Promise.all([
      fetchArrTagMap(client, "radarr", budget),
      fetchRadarrCutoffUnmetMap(client, budget),
    ]);
    const seen = new Set<number>();
    const result: RadarrLibraryMovie[] = [];
    for (const row of rawPayload) {
      const meta = libraryRowSchema.safeParse(row);
      if (!meta.success) continue;
      let movie: TmdbMovieData;
      try {
        movie = parseRadarrMovie(row);
      } catch {
        continue;
      }
      if (seen.has(movie.tmdbId)) continue;
      seen.add(movie.tmdbId);
      const cutoffInfo =
        cutoffMaps.byTmdbId.get(movie.tmdbId) ?? cutoffMaps.byRadarrId.get(meta.data.id);
      const rowFileMeta = extractArrFileMeta(meta.data.movieFile);
      const currentQuality = rowFileMeta.currentQuality ?? cutoffInfo?.currentQuality ?? null;
      const currentLanguages =
        rowFileMeta.currentLanguages.length > 0
          ? rowFileMeta.currentLanguages
          : (cutoffInfo?.currentLanguages ?? []);
      result.push({
        radarrId: meta.data.id,
        tmdbId: movie.tmdbId,
        imdbId: movie.imdbId,
        title: movie.germanTitle,
        originalTitle: movie.title,
        aliases: movie.aliases ?? [],
        tags: resolveArrTagLabels(meta.data.tags, tagMap),
        qualityProfileId: meta.data.qualityProfileId ?? null,
        minimumAvailability: meta.data.minimumAvailability ?? null,
        isAvailable: meta.data.isAvailable ?? true,
        year: movie.productionYear ?? null,
        runtimeMinutes: movie.runtime,
        monitored: meta.data.monitored,
        hasFile: meta.data.hasFile === true,
        cutoffUnmet: Boolean(cutoffInfo),
        currentQuality,
        currentLanguages,
      });
    }
    if (epoch !== cacheContextEpoch() || Date.now() >= budget.deadlineAt)
      throw new RadarrUnavailableError();
    return result;
  } catch (error) {
    logger.warn("Radarr", "Library snapshot sync failed", {
      provider: "radarr",
      ...describeError(error),
    });
    throw new RadarrUnavailableError();
  }
}

/** A bounded monitored library supplies RSS goals, not identities for source videos. */
export async function getRadarrMonitoredMovies(
  budget: RequestBudgetLike
): Promise<TmdbMovieData[]> {
  if ((await getSetting("integration.radarr.enabled")) !== "true") return [];
  try {
    const epoch = cacheContextEpoch();
    const url = await getSetting("integration.radarr.url");
    const limit = configuredSetting(
      "integration.radarr.inventoryMaxMiB",
      await getSetting("integration.radarr.inventoryMaxMiB")
    );
    const maximumBytes = Number(limit) * 1024 * 1024;
    const credential = await externalCredential("PINGUFUNK_RADARR_API_KEY");
    if (!url || !credential.configured || !credential.value) throw new RadarrUnavailableError();
    const tagFilter = readArrTagFilter(await getSetting("integration.radarr.tagFilter"));
    const key = metadataCacheKey(
      "radarr-monitored-inventory",
      [maximumBytes, tagFilter],
      [url, credential.value]
    );
    const assertCurrent = () => {
      if (epoch !== cacheContextEpoch() || Date.now() >= budget.deadlineAt)
        throw new RadarrUnavailableError();
    };
    assertCurrent();
    const stored = inventories.get(key);
    if (stored && Date.now() < stored.expiresAt) return structuredClone(stored.value);
    const client = createReadOnlyArrJsonClient(url, credential.value);
    // The API-v3 payload below defines compatibility; product versions do not.
    // Library responses include cover/overview fields; inventoryMaxMiB bounds response size.
    const rawPayload = await client(
      "api/v3/movie",
      undefined,
      { requestBudget: budget },
      maximumBytes
    );
    if (!Array.isArray(rawPayload)) throw new RadarrUnavailableError();
    const tagMap =
      tagFilter.length > 0 ? await fetchArrTagMap(client, "radarr", budget) : new Map();
    const seen = new Set<number>();
    const movies: TmdbMovieData[] = [];
    for (const row of rawPayload) {
      const meta = z
        .object({
          monitored: z.boolean(),
          isAvailable: z.boolean().optional(),
          tags: z.array(z.number().int().nonnegative()).max(256).nullish(),
        })
        .safeParse(row);
      if (!meta.success || !meta.data.monitored || meta.data.isAvailable === false) continue;
      if (tagFilter.length > 0) {
        const labels = resolveArrTagLabels(meta.data.tags, tagMap);
        if (!matchesArrTagFilter(labels, tagFilter)) continue;
      }
      let movie: TmdbMovieData;
      try {
        movie = parseRadarrMovie(row);
      } catch {
        // Isolate malformed inventory rows so one unexpected entry never breaks RSS.
        continue;
      }
      if (seen.has(movie.tmdbId)) continue;
      seen.add(movie.tmdbId);
      movies.push(movie);
    }
    assertCurrent();
    inventories.set(key, { value: structuredClone(movies), expiresAt: Date.now() + 60_000 });
    return movies;
  } catch (error) {
    logger.warn("Radarr", "Monitored movie inventory lookup failed", {
      provider: "radarr",
      ...describeError(error),
    });
    throw new RadarrUnavailableError();
  }
}

/** Disabled means no secret I/O or HTTP. Enabled failures cannot become empty success. */
export async function getRadarrMovie(
  tmdbId: number | null,
  imdbId: string | null,
  budget: RequestBudgetLike
): Promise<TmdbMovieData | null> {
  if ((await getSetting("integration.radarr.enabled")) !== "true") return null;
  try {
    if (
      (tmdbId === null && imdbId === null) ||
      (tmdbId !== null && !id.safeParse(tmdbId).success) ||
      (imdbId !== null && !/^tt\d{7,10}$/.test(imdbId))
    )
      throw new RadarrUnavailableError();
    const epoch = cacheContextEpoch();
    const baseUrl = await getSetting("integration.radarr.url");
    const credential = await externalCredential("PINGUFUNK_RADARR_API_KEY");
    if (!baseUrl || !credential.configured || !credential.value) throw new RadarrUnavailableError();
    const key = metadataCacheKey("radarr-movie", [tmdbId, imdbId], [baseUrl, credential.value]);
    const assertCurrent = () => {
      if (epoch !== cacheContextEpoch() || Date.now() >= budget.deadlineAt)
        throw new RadarrUnavailableError();
    };
    assertCurrent();
    const stored = cache.get(key);
    if (stored && Date.now() < stored.expiresAt) return structuredClone(stored.value);
    const client = createReadOnlyArrJsonClient(baseUrl, credential.value);
    // The API-v3 payload below defines compatibility; product versions do not.
    const query = new URLSearchParams(
      tmdbId !== null ? { tmdbId: String(tmdbId) } : { imdbId: imdbId! }
    );
    // Prefer persisted library metadata: the tmdbId filter is documented by
    // API v3 and does not depend on Skyhook being reachable during a search.
    // A malformed/mismatched local response must not become a remote fallback.
    let payload: unknown;
    if (tmdbId !== null) {
      const local = z
        .array(z.unknown())
        .max(1)
        .safeParse(await client("api/v3/movie", query, { requestBudget: budget }));
      if (!local.success) throw new RadarrUnavailableError();
      payload = local.data[0];
    }
    if (payload === undefined)
      payload = await client(
        tmdbId !== null ? "api/v3/movie/lookup/tmdb" : "api/v3/movie/lookup/imdb",
        query,
        { requestBudget: budget }
      );
    const movie = parseRadarrMovie(payload);
    if (
      (tmdbId !== null && movie.tmdbId !== tmdbId) ||
      (imdbId !== null && movie.imdbId !== imdbId)
    )
      throw new RadarrUnavailableError();
    assertCurrent();
    cache.set(key, { value: structuredClone(movie), expiresAt: Date.now() + 600_000 });
    return movie;
  } catch (error) {
    logger.warn("Radarr", "Single movie lookup failed", {
      provider: "radarr",
      tmdbId,
      imdbId,
      ...describeError(error),
    });
    throw new RadarrUnavailableError();
  }
}
