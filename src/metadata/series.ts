import { LRUCache } from "lru-cache";
import { prisma } from "@/lib/db";
import { writesEnabled } from "@/lib/write-gate";
import { getMetadataTTL, metadataCacheKey } from "@/lib/cache";
import { getSetting } from "@/lib/settings";
import { ProviderResponseError } from "@/lib/bounded-provider-json";
import type { HttpRequestBudget } from "@/lib/fetch-retry";
import { logger } from "@/lib/logger";
import { getShowInfoByTvdbId as getTvdbShow } from "@/services/tvdb";
import { getShowInfoByTvdbId as getTmdbShow } from "@/services/tmdb";
import {
  mergeSonarrShow,
  openSonarrSession,
  SonarrUnavailableError,
  type SonarrShow,
} from "@/services/sonarr-provider";
import {
  arrSeriesToSonarrShow,
  findArrSeriesByExternalId,
  getArrSeriesSnapshot,
} from "@/inventory/store";
import type { TvdbAlias, TvdbData } from "@/types";
import {
  getLocalShow,
  loadLocalShows,
  readBundledLocalShow,
  supplementLocalShow,
} from "./shows-catalogue";
import type { ArrMetadataSource, SeriesLookupInput } from "./types";

const baseShows = new LRUCache<string, TvdbData>({ max: 256, ttl: 600_000 });

async function readPersistentTvdbSeries(tvdbId: number): Promise<TvdbData | null> {
  try {
    const row = await prisma.tvdbSeries.findUnique({
      where: { id: tvdbId },
      include: { episodes: { orderBy: [{ seasonNumber: "asc" }, { episodeNumber: "asc" }] } },
    });
    if (!row || row.expiresAt.getTime() <= Date.now()) return null;
    let aliases: TvdbAlias[] = [];
    if (row.aliases) {
      try {
        const parsed = JSON.parse(row.aliases);
        if (Array.isArray(parsed)) {
          aliases = parsed.filter(
            (entry): entry is TvdbAlias =>
              entry && typeof entry === "object" && typeof entry.name === "string"
          );
        }
      } catch {
        aliases = [];
      }
    }
    return {
      id: row.id,
      name: row.name,
      germanName: row.germanName,
      aliases,
      episodes: row.episodes.map((ep) => ({
        name: ep.name ?? "",
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        aired: ep.aired,
        runtime: ep.runtime,
      })),
    };
  } catch {
    return null;
  }
}

async function persistTvdbSeries(data: TvdbData): Promise<void> {
  if (!writesEnabled()) return;
  const ttlSeconds = Math.max(60, getMetadataTTL());
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.tvdbSeries.upsert({
          where: { id: data.id },
          create: {
            id: data.id,
            name: data.name,
            germanName: data.germanName,
            aliases: JSON.stringify(data.aliases ?? []),
            cachedAt: now,
            expiresAt,
          },
          update: {
            name: data.name,
            germanName: data.germanName,
            aliases: JSON.stringify(data.aliases ?? []),
            cachedAt: now,
            expiresAt,
          },
        });
        await tx.tvdbEpisode.deleteMany({ where: { seriesId: data.id } });
        const chunkSize = 500;
        for (let i = 0; i < data.episodes.length; i += chunkSize) {
          const slice = data.episodes.slice(i, i + chunkSize);
          await tx.tvdbEpisode.createMany({
            data: slice.map((ep) => ({
              seriesId: data.id,
              seasonNumber: ep.seasonNumber,
              episodeNumber: ep.episodeNumber,
              name: ep.name || null,
              aired: ep.aired,
              runtime: ep.runtime,
            })),
          });
        }
      },
      { timeout: 30_000 }
    );
  } catch {
    logger.warn("Metadata", "Failed to persist TvdbSeries cache row", { tvdbId: data.id });
  }
}

export async function getBaseSeriesMetadata(
  tvdbId: number,
  budget?: HttpRequestBudget
): Promise<TvdbData | null> {
  if (!Number.isSafeInteger(tvdbId) || tvdbId < 1) return null;

  await loadLocalShows(budget);
  const localShow = getLocalShow(tvdbId);

  // Check persistent DB cache before calling external TVDB/TMDB APIs.
  const persisted = await readPersistentTvdbSeries(tvdbId);
  if (persisted) return supplementLocalShow(localShow, persisted);

  let providerUnavailable = false;
  const tvdbApiKey = await getSetting("api.tvdb.key");
  if (tvdbApiKey) {
    try {
      const tvdbResult = await getTvdbShow(tvdbId, budget);
      if (tvdbResult) {
        await persistTvdbSeries(tvdbResult);
        return supplementLocalShow(localShow, tvdbResult);
      }
    } catch {
      budget?.assertAvailable();
      providerUnavailable = true;
    }
  }

  const tmdbApiKey = await getSetting("api.tmdb.key");
  if (tmdbApiKey?.startsWith("eyJ")) {
    try {
      const tmdbResult = await getTmdbShow(tvdbId, budget);
      if (tmdbResult) {
        await persistTvdbSeries(tmdbResult);
        return supplementLocalShow(localShow, tmdbResult);
      }
    } catch {
      budget?.assertAvailable();
      providerUnavailable = true;
    }
  }

  if (localShow) return localShow;
  if (providerUnavailable) throw new ProviderResponseError();
  return null;
}

async function defaultGetArrSeries(
  tvdbId: number,
  budget?: HttpRequestBudget
): Promise<SonarrShow | null> {
  // Prefer persistent read-only ArrInventory snapshot so searches survive Sonarr restarts.
  const snapshot = await getArrSeriesSnapshot(tvdbId);
  if (snapshot) return arrSeriesToSonarrShow(snapshot);
  try {
    if ((await prisma.arrSeries.count()) > 0) return null;
  } catch {
    /* Fall back to live Sonarr when DB table is unavailable in isolated unit tests. */
  }

  const session = await openSonarrSession();
  if (!session) return null;
  return session.show(tvdbId, budget);
}

async function resolveTvdbIdFromExternalIds(
  input: SeriesLookupInput,
  budget?: HttpRequestBudget
): Promise<number | null> {
  if (input.tvdbId && Number.isSafeInteger(input.tvdbId) && input.tvdbId >= 1) {
    return input.tvdbId;
  }
  const hasExternal = Boolean(input.imdbId || input.tmdbId || input.tvMazeId || input.tvRageId);
  if (!hasExternal) return null;

  const snapshot = await findArrSeriesByExternalId({
    imdbId: input.imdbId,
    tmdbId: input.tmdbId,
    tvMazeId: input.tvMazeId,
    tvRageId: input.tvRageId,
  });
  if (snapshot) return snapshot.tvdbId;

  try {
    if ((await prisma.arrSeries.count()) > 0) return null;
  } catch {
    /* Fall back to live Sonarr inventory when DB is unavailable in isolated unit tests. */
  }
  const session = await openSonarrSession();
  if (!session || !budget) return null;
  const inventory = await session.inventory(budget);
  const normalizedImdb = input.imdbId?.trim().toLowerCase();
  const canonicalImdb =
    normalizedImdb && /^tt\d+$/.test(normalizedImdb)
      ? normalizedImdb
      : normalizedImdb && /^\d+$/.test(normalizedImdb)
        ? `tt${normalizedImdb}`
        : null;
  const matched = inventory.find(
    (s) =>
      (canonicalImdb && s.imdbId === canonicalImdb) ||
      (input.tmdbId && s.tmdbId === input.tmdbId) ||
      (input.tvMazeId && s.tvMazeId === input.tvMazeId) ||
      (input.tvRageId && s.tvRageId === input.tvRageId)
  );
  return matched?.tvdbId ?? null;
}

/**
 * Source-agnostic series resolution shared by ARD, ARTE, ZDF, SRF and YouTube.
 * Precedence: curated data/shows.json (mediathekProgrammes) + persistent TVDB/TMDB DB cache
 * + read-only ArrInventory snapshot (or live Sonarr fallback when cold).
 */
export async function resolveSeries(
  input: SeriesLookupInput,
  budget?: HttpRequestBudget,
  arrSource?: Pick<ArrMetadataSource, "getSeries">
): Promise<TvdbData | null> {
  const tvdbId = await resolveTvdbIdFromExternalIds(input, budget);
  if (tvdbId === null || !Number.isSafeInteger(tvdbId) || tvdbId < 1) return null;

  let base: TvdbData | null = null;
  let baseUnavailable = false;
  try {
    base = await getBaseSeriesMetadata(tvdbId, budget);
  } catch {
    budget?.assertAvailable();
    baseUnavailable = true;
  }
  if (base) baseShows.set(metadataCacheKey("sonarr-base", tvdbId, null), structuredClone(base));

  try {
    const supplemental = arrSource
      ? await arrSource.getSeries(tvdbId, budget)
      : await defaultGetArrSeries(tvdbId, budget);
    if (baseUnavailable && !supplemental) throw new SonarrUnavailableError();
    return supplemental ? mergeSonarrShow(base, supplemental) : base;
  } catch {
    if (base) return { ...base, sonarrUnavailable: true };
    throw new SonarrUnavailableError();
  }
}

export async function getBaseSeriesForRss(tvdbId: number): Promise<TvdbData | null> {
  const cached = baseShows.get(metadataCacheKey("sonarr-base", tvdbId, null));
  if (cached) return structuredClone(cached);
  const persisted = await readPersistentTvdbSeries(tvdbId);
  const local = await readBundledLocalShow(tvdbId);
  if (persisted) return supplementLocalShow(local, persisted);
  return local;
}
