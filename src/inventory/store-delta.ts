import { prisma, writeTransaction } from "@/lib/db";
import { writesEnabled } from "@/lib/write-gate";
import type { SonarrEpisodeMetadata, SonarrSeriesMetadata } from "@/metadata/sonarr-metadata";
import type { RadarrLibraryMovie } from "@/inventory/radarr-provider";
import {
  fingerprintDbMovieRow,
  fingerprintDbSeriesRow,
  fingerprintIncomingRadarrMovie,
  fingerprintIncomingSonarrShow,
  parseSeriesType,
} from "./store-mappers";

export const SONARR_PAYLOAD_HASH_KEY = "internal.inventory.sonarrPayloadHash";
export const SONARR_LAST_SYNCED_AT_KEY = "internal.inventory.sonarrLastSyncedAt";
export const RADARR_PAYLOAD_HASH_KEY = "internal.inventory.radarrPayloadHash";
export const RADARR_LAST_SYNCED_AT_KEY = "internal.inventory.radarrLastSyncedAt";

const DELETE_CHUNK_SIZE = 500;
const EPISODE_INSERT_CHUNK_SIZE = 500;
const SERIES_DELTA_BATCH_SIZE = 50;
const MOVIE_DELTA_BATCH_SIZE = 200;

export interface InventoryDeltaResult {
  written: number;
  deleted: number;
  unchanged: number;
}

/**
 * Deterministic per-series delta upsert for the read-only Sonarr snapshot.
 * Compares per-series canonical fingerprints against the current DB state so unchanged series
 * trigger zero DB writes, obsolete series are removed in chunks, and changed/new series are
 * written in bounded short transactions (no monolithic 60s full-table wipe/reinsert).
 * Strict no-op when `PINGUFUNK_WRITES_ENABLED=0`.
 */
export async function replaceSonarrSnapshot(
  items: Array<{ series: SonarrSeriesMetadata; episodes: SonarrEpisodeMetadata[] }>,
  syncedAt = new Date(),
  options?: { retainTvdbIds?: number[] }
): Promise<InventoryDeltaResult> {
  if (!writesEnabled()) return { written: 0, deleted: 0, unchanged: 0 };

  const dedupedItems = [...new Map(items.map((item) => [item.series.tvdbId, item])).values()];
  const keepSet = new Set([
    ...dedupedItems.map((item) => item.series.tvdbId),
    ...(options?.retainTvdbIds ?? []),
  ]);

  if (keepSet.size === 0) {
    const deleted = await writeTransaction(async (tx) => {
      const result = await tx.arrSeries.deleteMany();
      return result.count;
    });
    return { written: 0, deleted, unchanged: 0 };
  }

  // Read existing snapshot fingerprints outside the write lock to compute the minimal delta.
  const existingRows = await prisma.arrSeries.findMany({
    include: {
      episodes: {
        select: {
          sonarrEpisodeId: true,
          seriesTvdbId: true,
          seasonNumber: true,
          episodeNumber: true,
          title: true,
          airDate: true,
          airDateUtc: true,
          runtimeMinutes: true,
          monitored: true,
          hasFile: true,
          syncedAt: true,
        },
      },
    },
  });

  const existingFingerprints = new Map<number, string>();
  const obsoleteTvdbIds: number[] = [];
  for (const row of existingRows) {
    if (!keepSet.has(row.tvdbId)) {
      obsoleteTvdbIds.push(row.tvdbId);
      continue;
    }
    existingFingerprints.set(row.tvdbId, fingerprintDbSeriesRow(row));
  }

  const changedItems: Array<{ series: SonarrSeriesMetadata; episodes: SonarrEpisodeMetadata[] }> =
    [];
  let unchanged = 0;
  for (const item of dedupedItems) {
    const nextFingerprint = fingerprintIncomingSonarrShow(item);
    if (existingFingerprints.get(item.series.tvdbId) === nextFingerprint) {
      unchanged++;
      continue;
    }
    changedItems.push(item);
  }

  if (obsoleteTvdbIds.length > 0) {
    await writeTransaction(async (tx) => {
      for (let i = 0; i < obsoleteTvdbIds.length; i += DELETE_CHUNK_SIZE) {
        await tx.arrSeries.deleteMany({
          where: { tvdbId: { in: obsoleteTvdbIds.slice(i, i + DELETE_CHUNK_SIZE) } },
        });
      }
    });
  }

  for (let offset = 0; offset < changedItems.length; offset += SERIES_DELTA_BATCH_SIZE) {
    const batch = changedItems.slice(offset, offset + SERIES_DELTA_BATCH_SIZE);
    await writeTransaction(
      async (tx) => {
        for (const { series, episodes } of batch) {
          await tx.arrSeries.upsert({
            where: { tvdbId: series.tvdbId },
            create: {
              tvdbId: series.tvdbId,
              sonarrId: series.sonarrId,
              title: series.title,
              aliasesJson: JSON.stringify(series.aliases ?? []),
              seriesType: parseSeriesType(series.seriesType),
              imdbId: series.imdbId ?? null,
              tmdbId: series.tmdbId ?? null,
              tvMazeId: series.tvMazeId ?? null,
              tvRageId: series.tvRageId ?? null,
              monitored: series.monitored,
              syncedAt,
            },
            update: {
              sonarrId: series.sonarrId,
              title: series.title,
              aliasesJson: JSON.stringify(series.aliases ?? []),
              seriesType: parseSeriesType(series.seriesType),
              imdbId: series.imdbId ?? null,
              tmdbId: series.tmdbId ?? null,
              tvMazeId: series.tvMazeId ?? null,
              tvRageId: series.tvRageId ?? null,
              monitored: series.monitored,
              syncedAt,
            },
          });
          await tx.arrEpisode.deleteMany({ where: { seriesTvdbId: series.tvdbId } });
          const dedupedEpisodes = [...new Map(episodes.map((ep) => [ep.sonarrId, ep])).values()];
          for (let i = 0; i < dedupedEpisodes.length; i += EPISODE_INSERT_CHUNK_SIZE) {
            const slice = dedupedEpisodes.slice(i, i + EPISODE_INSERT_CHUNK_SIZE);
            await tx.arrEpisode.createMany({
              data: slice.map((ep) => ({
                sonarrEpisodeId: ep.sonarrId,
                seriesTvdbId: series.tvdbId,
                seasonNumber: ep.seasonNumber,
                episodeNumber: ep.episodeNumber,
                title: ep.title,
                airDate: ep.airedDay ?? null,
                airDateUtc: ep.aired,
                runtimeMinutes:
                  ep.expectedRuntimeSeconds !== null
                    ? Math.round(ep.expectedRuntimeSeconds / 60)
                    : null,
                monitored: ep.monitored,
                hasFile: ep.hasFile,
                syncedAt,
              })),
            });
          }
        }
      },
      { timeout: 30_000 }
    );
  }

  return {
    written: changedItems.length,
    deleted: obsoleteTvdbIds.length,
    unchanged,
  };
}

export async function clearSonarrSnapshot(): Promise<void> {
  if (!writesEnabled()) return;
  await prisma.arrSeries.deleteMany();
  await prisma.config.deleteMany({
    where: { key: { in: [SONARR_PAYLOAD_HASH_KEY, SONARR_LAST_SYNCED_AT_KEY] } },
  });
}

/**
 * Deterministic per-movie delta upsert for the read-only Radarr snapshot.
 * Skips unchanged movies completely, removes obsolete movies in chunks, and upserts only
 * changed/new rows in bounded batches. Strict no-op when `PINGUFUNK_WRITES_ENABLED=0`.
 */
export async function replaceRadarrSnapshot(
  movies: RadarrLibraryMovie[],
  syncedAt = new Date()
): Promise<InventoryDeltaResult> {
  if (!writesEnabled()) return { written: 0, deleted: 0, unchanged: 0 };

  const deduped = [...new Map(movies.map((movie) => [movie.tmdbId, movie])).values()];
  if (deduped.length === 0) {
    const deleted = await writeTransaction(async (tx) => {
      const result = await tx.arrMovie.deleteMany();
      return result.count;
    });
    return { written: 0, deleted, unchanged: 0 };
  }

  const incomingIds = new Set(deduped.map((movie) => movie.tmdbId));
  const existingRows = await prisma.arrMovie.findMany();
  const existingFingerprints = new Map<number, string>();
  const obsoleteTmdbIds: number[] = [];
  for (const row of existingRows) {
    if (!incomingIds.has(row.tmdbId)) {
      obsoleteTmdbIds.push(row.tmdbId);
      continue;
    }
    existingFingerprints.set(row.tmdbId, fingerprintDbMovieRow(row));
  }

  const changedMovies: RadarrLibraryMovie[] = [];
  let unchanged = 0;
  for (const movie of deduped) {
    if (existingFingerprints.get(movie.tmdbId) === fingerprintIncomingRadarrMovie(movie)) {
      unchanged++;
      continue;
    }
    changedMovies.push(movie);
  }

  if (obsoleteTmdbIds.length > 0) {
    await writeTransaction(async (tx) => {
      for (let i = 0; i < obsoleteTmdbIds.length; i += DELETE_CHUNK_SIZE) {
        await tx.arrMovie.deleteMany({
          where: { tmdbId: { in: obsoleteTmdbIds.slice(i, i + DELETE_CHUNK_SIZE) } },
        });
      }
    });
  }

  for (let offset = 0; offset < changedMovies.length; offset += MOVIE_DELTA_BATCH_SIZE) {
    const batch = changedMovies.slice(offset, offset + MOVIE_DELTA_BATCH_SIZE);
    await writeTransaction(
      async (tx) => {
        for (const movie of batch) {
          await tx.arrMovie.upsert({
            where: { tmdbId: movie.tmdbId },
            create: {
              tmdbId: movie.tmdbId,
              radarrId: movie.radarrId,
              imdbId: movie.imdbId,
              title: movie.title,
              originalTitle: movie.originalTitle,
              aliasesJson: JSON.stringify(movie.aliases),
              year: movie.year,
              runtimeMinutes: movie.runtimeMinutes,
              monitored: movie.monitored,
              hasFile: movie.hasFile,
              syncedAt,
            },
            update: {
              radarrId: movie.radarrId,
              imdbId: movie.imdbId,
              title: movie.title,
              originalTitle: movie.originalTitle,
              aliasesJson: JSON.stringify(movie.aliases),
              year: movie.year,
              runtimeMinutes: movie.runtimeMinutes,
              monitored: movie.monitored,
              hasFile: movie.hasFile,
              syncedAt,
            },
          });
        }
      },
      { timeout: 30_000 }
    );
  }

  return {
    written: changedMovies.length,
    deleted: obsoleteTmdbIds.length,
    unchanged,
  };
}

export async function clearRadarrSnapshot(): Promise<void> {
  if (!writesEnabled()) return;
  await prisma.arrMovie.deleteMany();
  await prisma.config.deleteMany({
    where: { key: { in: [RADARR_PAYLOAD_HASH_KEY, RADARR_LAST_SYNCED_AT_KEY] } },
  });
}
