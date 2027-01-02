import { prisma, writeTransaction } from "@/lib/db";
import { normalizeArrMinimumAvailability, normalizeArrMovieStatus } from "@/lib/arr-movie-status";
import { parseAliases } from "@/lib/title-search-terms";
import { writesEnabled } from "@/lib/write-gate";
import type { SonarrShow } from "@/inventory/sonarr-provider";
import type { SonarrEpisodeMetadata, SonarrSeriesMetadata } from "@/metadata/sonarr-metadata";
import type { RadarrLibraryMovie } from "@/inventory/radarr-provider";
import type { TmdbMovieData } from "@/types";
import type {
  InventoryEpisodeSnapshot,
  InventoryMovieSnapshot,
  InventorySeriesSnapshot,
} from "./types";

export const SONARR_PAYLOAD_HASH_KEY = "internal.inventory.sonarrPayloadHash";
export const SONARR_LAST_SYNCED_AT_KEY = "internal.inventory.sonarrLastSyncedAt";
export const RADARR_PAYLOAD_HASH_KEY = "internal.inventory.radarrPayloadHash";
export const RADARR_LAST_SYNCED_AT_KEY = "internal.inventory.radarrLastSyncedAt";

function maxSyncTimestamp(rowDate: Date | null, configIso: string | undefined): Date | null {
  const parsed = configIso ? Date.parse(configIso) : Number.NaN;
  const configDate = Number.isFinite(parsed) ? new Date(parsed) : null;
  if (!rowDate) return configDate;
  if (!configDate) return rowDate;
  return configDate.getTime() > rowDate.getTime() ? configDate : rowDate;
}

export function arrMovieToTmdbData(row: InventoryMovieSnapshot): TmdbMovieData {
  return {
    tmdbId: row.tmdbId,
    imdbId: row.imdbId,
    title: row.originalTitle || row.title,
    germanTitle: row.title,
    aliases: row.aliases,
    runtime: row.runtimeMinutes,
    productionYear: row.year,
    releaseDate: null,
  };
}

export function arrSeriesToSonarrShow(row: InventorySeriesSnapshot): SonarrShow {
  return {
    series: {
      sonarrId: row.sonarrId,
      tvdbId: row.tvdbId,
      title: row.title,
      monitored: row.monitored,
      seriesType: row.seriesType,
      imdbId: row.imdbId,
      tmdbId: row.tmdbId,
      tvMazeId: row.tvMazeId,
      tvRageId: row.tvRageId,
      aliases: row.aliases,
    },
    episodes: row.episodes.map((ep) => ({
      sonarrId: ep.sonarrEpisodeId,
      seriesId: row.sonarrId,
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      ...(ep.absoluteEpisodeNumber !== null && ep.absoluteEpisodeNumber > 0
        ? { absoluteEpisodeNumber: ep.absoluteEpisodeNumber }
        : {}),
      title: ep.title,
      aired: ep.airDateUtc,
      ...(ep.airDate ? { airedDay: ep.airDate } : {}),
      expectedRuntimeSeconds: ep.runtimeMinutes !== null ? ep.runtimeMinutes * 60 : null,
      monitored: ep.monitored,
      hasFile: ep.hasFile,
    })),
  };
}

function parseSeriesType(raw: string | undefined): "standard" | "daily" | "anime" {
  return raw === "daily" || raw === "anime" ? raw : "standard";
}

function mapSeriesRow(row: {
  tvdbId: number;
  sonarrId: number;
  title: string;
  aliasesJson: string;
  seriesType: string;
  imdbId: string | null;
  tmdbId: number | null;
  tvMazeId: number | null;
  tvRageId: number | null;
  monitored: boolean;
  syncedAt: Date;
  episodes?: Array<{
    sonarrEpisodeId: number;
    seriesTvdbId: number;
    seasonNumber: number;
    episodeNumber: number;
    absoluteEpisodeNumber: number | null;
    title: string;
    airDate: string | null;
    airDateUtc: Date | null;
    runtimeMinutes: number | null;
    monitored: boolean;
    hasFile: boolean;
    syncedAt: Date;
  }>;
}): InventorySeriesSnapshot {
  return {
    tvdbId: row.tvdbId,
    sonarrId: row.sonarrId,
    title: row.title,
    aliases: parseAliases(row.aliasesJson),
    seriesType: parseSeriesType(row.seriesType),
    imdbId: row.imdbId,
    tmdbId: row.tmdbId,
    tvMazeId: row.tvMazeId,
    tvRageId: row.tvRageId,
    monitored: row.monitored,
    syncedAt: row.syncedAt,
    episodes: (row.episodes ?? []).map((ep) => ({ ...ep })),
  };
}

function mapMovieRow(row: {
  tmdbId: number;
  radarrId: number;
  imdbId: string | null;
  title: string;
  originalTitle: string;
  aliasesJson: string;
  year: number | null;
  runtimeMinutes: number | null;
  status: string | null;
  minimumAvailability: string | null;
  monitored: boolean;
  hasFile: boolean;
  syncedAt: Date;
}): InventoryMovieSnapshot {
  return {
    tmdbId: row.tmdbId,
    radarrId: row.radarrId,
    imdbId: row.imdbId,
    title: row.title,
    originalTitle: row.originalTitle,
    aliases: parseAliases(row.aliasesJson),
    year: row.year,
    runtimeMinutes: row.runtimeMinutes,
    status: row.status,
    minimumAvailability: row.minimumAvailability,
    monitored: row.monitored,
    hasFile: row.hasFile,
    syncedAt: row.syncedAt,
  };
}

/** Resolve an ArrSeries snapshot by external Newznab IDs (`imdbid`, `tmdbid`, `tvmazeid`, `rid`). */
export async function findArrSeriesByExternalId(lookup: {
  imdbId?: string | null;
  tmdbId?: number | null;
  tvMazeId?: number | null;
  tvRageId?: number | null;
}): Promise<InventorySeriesSnapshot | null> {
  const include = {
    episodes: { orderBy: [{ seasonNumber: "asc" as const }, { episodeNumber: "asc" as const }] },
  };
  try {
    if (lookup.imdbId) {
      const normalized = lookup.imdbId.trim().toLowerCase();
      const canonical = /^tt\d+$/.test(normalized)
        ? normalized
        : /^\d+$/.test(normalized)
          ? `tt${normalized}`
          : null;
      if (canonical) {
        const row = await prisma.arrSeries.findFirst({ where: { imdbId: canonical }, include });
        if (row) return mapSeriesRow(row);
      }
    }
    if (lookup.tmdbId && Number.isSafeInteger(lookup.tmdbId) && lookup.tmdbId > 0) {
      const row = await prisma.arrSeries.findFirst({ where: { tmdbId: lookup.tmdbId }, include });
      if (row) return mapSeriesRow(row);
    }
    if (lookup.tvMazeId && Number.isSafeInteger(lookup.tvMazeId) && lookup.tvMazeId > 0) {
      const row = await prisma.arrSeries.findFirst({
        where: { tvMazeId: lookup.tvMazeId },
        include,
      });
      if (row) return mapSeriesRow(row);
    }
    if (lookup.tvRageId && Number.isSafeInteger(lookup.tvRageId) && lookup.tvRageId > 0) {
      const row = await prisma.arrSeries.findFirst({
        where: { tvRageId: lookup.tvRageId },
        include,
      });
      if (row) return mapSeriesRow(row);
    }
    return null;
  } catch {
    return null;
  }
}

export async function listArrSeriesSnapshots(options?: {
  monitoredOnly?: boolean;
  includeEpisodes?: boolean;
}): Promise<InventorySeriesSnapshot[]> {
  try {
    const rows = await prisma.arrSeries.findMany({
      where: options?.monitoredOnly ? { monitored: true } : undefined,
      include: options?.includeEpisodes
        ? { episodes: { orderBy: [{ seasonNumber: "asc" }, { episodeNumber: "asc" }] } }
        : undefined,
      orderBy: { title: "asc" },
    });
    return rows.map((row) => mapSeriesRow(row));
  } catch {
    return [];
  }
}

export async function listWantedArrEpisodes(): Promise<
  Array<{ series: Omit<InventorySeriesSnapshot, "episodes">; episode: InventoryEpisodeSnapshot }>
> {
  try {
    const rows = await prisma.arrEpisode.findMany({
      where: {
        monitored: true,
        hasFile: false,
        series: { monitored: true },
      },
      include: { series: true },
      orderBy: [{ seriesTvdbId: "asc" }, { seasonNumber: "asc" }, { episodeNumber: "asc" }],
    });
    return rows.map((row) => ({
      series: {
        tvdbId: row.series.tvdbId,
        sonarrId: row.series.sonarrId,
        title: row.series.title,
        aliases: parseAliases(row.series.aliasesJson),
        seriesType: parseSeriesType(row.series.seriesType),
        imdbId: row.series.imdbId,
        tmdbId: row.series.tmdbId,
        tvMazeId: row.series.tvMazeId,
        tvRageId: row.series.tvRageId,
        monitored: row.series.monitored,
        syncedAt: row.series.syncedAt,
      },
      episode: {
        sonarrEpisodeId: row.sonarrEpisodeId,
        seriesTvdbId: row.seriesTvdbId,
        seasonNumber: row.seasonNumber,
        episodeNumber: row.episodeNumber,
        absoluteEpisodeNumber: row.absoluteEpisodeNumber,
        title: row.title,
        airDate: row.airDate,
        airDateUtc: row.airDateUtc,
        runtimeMinutes: row.runtimeMinutes,
        monitored: row.monitored,
        hasFile: row.hasFile,
        syncedAt: row.syncedAt,
      },
    }));
  } catch {
    return [];
  }
}

export async function listArrMovieSnapshots(options?: {
  monitoredOnly?: boolean;
  missingOnly?: boolean;
}): Promise<InventoryMovieSnapshot[]> {
  try {
    const rows = await prisma.arrMovie.findMany({
      where: {
        ...(options?.monitoredOnly ? { monitored: true } : {}),
        ...(options?.missingOnly ? { hasFile: false } : {}),
      },
      orderBy: { title: "asc" },
    });
    return rows.map(mapMovieRow);
  } catch {
    return [];
  }
}

function sameNullableTime(a: Date | null, b: Date | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.getTime() === b.getTime();
}

/**
 * Atomically reconcile the read-only Sonarr snapshot via batched incremental diff.
 * Never writes when PINGUFUNK_WRITES_ENABLED=0. Optional `retainTvdbIds` keeps
 * previously synced rows for series whose per-series fetch failed.
 * Unchanged rows are never rewritten (preserving `syncedAt`), while new/changed rows
 * are applied in 500-row chunked batches so bulk metadata refreshes stay well within
 * the 60s transaction budget on both SQLite and PostgreSQL.
 */
export async function replaceSonarrSnapshot(
  items: Array<{ series: SonarrSeriesMetadata; episodes: SonarrEpisodeMetadata[] }>,
  syncedAt = new Date(),
  options?: { retainTvdbIds?: number[] }
): Promise<void> {
  if (!writesEnabled()) return;
  const chunkSize = 500;
  // Dedupe incoming series by tvdbId (last entry wins, matching previous upsert behavior).
  const dedupedItems = [...new Map(items.map((entry) => [entry.series.tvdbId, entry])).values()];

  await writeTransaction(
    async (tx) => {
      const keepSet = new Set([
        ...dedupedItems.map((item) => item.series.tvdbId),
        ...(options?.retainTvdbIds ?? []),
      ]);
      if (keepSet.size === 0) {
        await tx.arrSeries.deleteMany();
        return;
      }

      // Preload existing series + episodes sequentially on the transaction connection
      // (avoids N per-series SELECTs and catches cross-series `sonarrEpisodeId` PK collisions).
      const existingSeriesRows = await tx.arrSeries.findMany();
      const allExistingEpisodes = await tx.arrEpisode.findMany();
      const existingSeriesByTvdb = new Map(existingSeriesRows.map((row) => [row.tvdbId, row]));
      const existingEpisodesBySeries = new Map<number, typeof allExistingEpisodes>();
      const existingEpisodeByPk = new Map<number, (typeof allExistingEpisodes)[number]>();
      for (const ep of allExistingEpisodes) {
        existingEpisodeByPk.set(ep.sonarrEpisodeId, ep);
        let bucket = existingEpisodesBySeries.get(ep.seriesTvdbId);
        if (!bucket) {
          bucket = [];
          existingEpisodesBySeries.set(ep.seriesTvdbId, bucket);
        }
        bucket.push(ep);
      }

      const obsoleteTvdbIds = existingSeriesRows
        .map((row) => row.tvdbId)
        .filter((tvdbId) => !keepSet.has(tvdbId));
      const obsoleteTvdbSet = new Set(obsoleteTvdbIds);
      for (let i = 0; i < obsoleteTvdbIds.length; i += chunkSize) {
        await tx.arrSeries.deleteMany({
          where: { tvdbId: { in: obsoleteTvdbIds.slice(i, i + chunkSize) } },
        });
      }
      // Remove cascade-deleted episodes from our in-memory PK lookup so they aren't deleted twice.
      for (const [epPk, epRow] of existingEpisodeByPk) {
        if (obsoleteTvdbSet.has(epRow.seriesTvdbId)) existingEpisodeByPk.delete(epPk);
      }

      const episodeIdsToDelete = new Set<number>();
      const episodesToInsert: Array<{
        sonarrEpisodeId: number;
        seriesTvdbId: number;
        seasonNumber: number;
        episodeNumber: number;
        absoluteEpisodeNumber: number | null;
        title: string;
        airDate: string | null;
        airDateUtc: Date | null;
        runtimeMinutes: number | null;
        monitored: boolean;
        hasFile: boolean;
        syncedAt: Date;
      }> = [];
      // Track globally assigned incoming episode PKs so two series in the same payload cannot collide.
      const claimedIncomingEpisodeIds = new Set<number>();

      for (const { series, episodes } of dedupedItems) {
        const aliasesJson = JSON.stringify(series.aliases ?? []);
        const seriesType = parseSeriesType(series.seriesType);
        const imdbId = series.imdbId ?? null;
        const tmdbId = series.tmdbId ?? null;
        const tvMazeId = series.tvMazeId ?? null;
        const tvRageId = series.tvRageId ?? null;
        const existingSeries = existingSeriesByTvdb.get(series.tvdbId);
        let seriesRowWritten = false;

        if (!existingSeries) {
          await tx.arrSeries.create({
            data: {
              tvdbId: series.tvdbId,
              sonarrId: series.sonarrId,
              title: series.title,
              aliasesJson,
              seriesType,
              imdbId,
              tmdbId,
              tvMazeId,
              tvRageId,
              monitored: series.monitored,
              syncedAt,
            },
          });
          seriesRowWritten = true;
        } else if (
          existingSeries.sonarrId !== series.sonarrId ||
          existingSeries.title !== series.title ||
          existingSeries.aliasesJson !== aliasesJson ||
          existingSeries.seriesType !== seriesType ||
          existingSeries.imdbId !== imdbId ||
          existingSeries.tmdbId !== tmdbId ||
          existingSeries.tvMazeId !== tvMazeId ||
          existingSeries.tvRageId !== tvRageId ||
          existingSeries.monitored !== series.monitored
        ) {
          await tx.arrSeries.update({
            where: { tvdbId: series.tvdbId },
            data: {
              sonarrId: series.sonarrId,
              title: series.title,
              aliasesJson,
              seriesType,
              imdbId,
              tmdbId,
              tvMazeId,
              tvRageId,
              monitored: series.monitored,
              syncedAt,
            },
          });
          seriesRowWritten = true;
        }

        const dedupedEpisodes = [...new Map(episodes.map((ep) => [ep.sonarrId, ep])).values()];
        const existingSeriesEps = existingEpisodesBySeries.get(series.tvdbId) ?? [];
        const incomingEpIds = new Set(dedupedEpisodes.map((ep) => ep.sonarrId));
        let seriesEpisodesChanged = false;

        for (const existingEp of existingSeriesEps) {
          if (!incomingEpIds.has(existingEp.sonarrEpisodeId)) {
            episodeIdsToDelete.add(existingEp.sonarrEpisodeId);
            seriesEpisodesChanged = true;
          }
        }

        for (const ep of dedupedEpisodes) {
          if (claimedIncomingEpisodeIds.has(ep.sonarrId)) continue;
          claimedIncomingEpisodeIds.add(ep.sonarrId);

          const runtimeMinutes =
            ep.expectedRuntimeSeconds !== null ? Math.round(ep.expectedRuntimeSeconds / 60) : null;
          const airDate = ep.airedDay ?? null;
          const absoluteEpisodeNumber =
            typeof ep.absoluteEpisodeNumber === "number" &&
            Number.isSafeInteger(ep.absoluteEpisodeNumber) &&
            ep.absoluteEpisodeNumber > 0
              ? ep.absoluteEpisodeNumber
              : null;
          const existingEp = existingEpisodeByPk.get(ep.sonarrId);
          const sameRow =
            existingEp &&
            existingEp.seriesTvdbId === series.tvdbId &&
            existingEp.seasonNumber === ep.seasonNumber &&
            existingEp.episodeNumber === ep.episodeNumber &&
            existingEp.absoluteEpisodeNumber === absoluteEpisodeNumber &&
            existingEp.title === ep.title &&
            existingEp.airDate === airDate &&
            sameNullableTime(existingEp.airDateUtc, ep.aired) &&
            existingEp.runtimeMinutes === runtimeMinutes &&
            existingEp.monitored === ep.monitored &&
            existingEp.hasFile === ep.hasFile;
          if (sameRow) continue;

          if (existingEp) {
            // Covers both same-series updates and cross-series `sonarrEpisodeId` PK reassignments.
            episodeIdsToDelete.add(ep.sonarrId);
          }
          episodesToInsert.push({
            sonarrEpisodeId: ep.sonarrId,
            seriesTvdbId: series.tvdbId,
            seasonNumber: ep.seasonNumber,
            episodeNumber: ep.episodeNumber,
            absoluteEpisodeNumber,
            title: ep.title,
            airDate,
            airDateUtc: ep.aired,
            runtimeMinutes,
            monitored: ep.monitored,
            hasFile: ep.hasFile,
            syncedAt,
          });
          seriesEpisodesChanged = true;
        }

        if (!seriesRowWritten && seriesEpisodesChanged) {
          await tx.arrSeries.update({
            where: { tvdbId: series.tvdbId },
            data: { syncedAt },
          });
        }
      }

      const deleteList = [...episodeIdsToDelete];
      for (let i = 0; i < deleteList.length; i += chunkSize) {
        await tx.arrEpisode.deleteMany({
          where: { sonarrEpisodeId: { in: deleteList.slice(i, i + chunkSize) } },
        });
      }
      for (let i = 0; i < episodesToInsert.length; i += chunkSize) {
        await tx.arrEpisode.createMany({ data: episodesToInsert.slice(i, i + chunkSize) });
      }
    },
    { timeout: 60_000 }
  );
}

export async function clearSonarrSnapshot(): Promise<void> {
  if (!writesEnabled()) return;
  await prisma.arrSeries.deleteMany();
  await prisma.config.deleteMany({
    where: { key: { in: [SONARR_PAYLOAD_HASH_KEY, SONARR_LAST_SYNCED_AT_KEY] } },
  });
}

/** Atomically reconcile the read-only Radarr snapshot via batched incremental diff. Never writes when PINGUFUNK_WRITES_ENABLED=0. */
export async function replaceRadarrSnapshot(
  movies: RadarrLibraryMovie[],
  syncedAt = new Date()
): Promise<void> {
  if (!writesEnabled()) return;
  const chunkSize = 500;
  const deduped = [...new Map(movies.map((movie) => [movie.tmdbId, movie])).values()];
  await writeTransaction(
    async (tx) => {
      if (deduped.length === 0) {
        await tx.arrMovie.deleteMany();
        return;
      }
      const existingMovies = await tx.arrMovie.findMany();
      const existingByTmdb = new Map(existingMovies.map((row) => [row.tmdbId, row]));
      const incomingIds = new Set(deduped.map((movie) => movie.tmdbId));
      const idsToDelete = existingMovies
        .map((row) => row.tmdbId)
        .filter((tmdbId) => !incomingIds.has(tmdbId));

      const toInsert: Array<{
        tmdbId: number;
        radarrId: number;
        imdbId: string | null;
        title: string;
        originalTitle: string;
        aliasesJson: string;
        year: number | null;
        runtimeMinutes: number | null;
        status: string | null;
        minimumAvailability: string | null;
        monitored: boolean;
        hasFile: boolean;
        syncedAt: Date;
      }> = [];
      for (const movie of deduped) {
        const aliasesJson = JSON.stringify(movie.aliases);
        const status = normalizeArrMovieStatus(movie.status);
        const minimumAvailability = normalizeArrMinimumAvailability(movie.minimumAvailability);
        const existing = existingByTmdb.get(movie.tmdbId);
        const sameRow =
          existing &&
          existing.radarrId === movie.radarrId &&
          existing.imdbId === movie.imdbId &&
          existing.title === movie.title &&
          existing.originalTitle === movie.originalTitle &&
          existing.aliasesJson === aliasesJson &&
          existing.year === movie.year &&
          existing.runtimeMinutes === movie.runtimeMinutes &&
          existing.status === status &&
          existing.minimumAvailability === minimumAvailability &&
          existing.monitored === movie.monitored &&
          existing.hasFile === movie.hasFile;
        if (sameRow) continue;

        if (existing) idsToDelete.push(movie.tmdbId);
        toInsert.push({
          tmdbId: movie.tmdbId,
          radarrId: movie.radarrId,
          imdbId: movie.imdbId,
          title: movie.title,
          originalTitle: movie.originalTitle,
          aliasesJson,
          year: movie.year,
          runtimeMinutes: movie.runtimeMinutes,
          status,
          minimumAvailability,
          monitored: movie.monitored,
          hasFile: movie.hasFile,
          syncedAt,
        });
      }

      for (let i = 0; i < idsToDelete.length; i += chunkSize) {
        await tx.arrMovie.deleteMany({
          where: { tmdbId: { in: idsToDelete.slice(i, i + chunkSize) } },
        });
      }
      for (let i = 0; i < toInsert.length; i += chunkSize) {
        await tx.arrMovie.createMany({ data: toInsert.slice(i, i + chunkSize) });
      }
    },
    { timeout: 60_000 }
  );
}

export async function clearRadarrSnapshot(): Promise<void> {
  if (!writesEnabled()) return;
  await prisma.arrMovie.deleteMany();
  await prisma.config.deleteMany({
    where: { key: { in: [RADARR_PAYLOAD_HASH_KEY, RADARR_LAST_SYNCED_AT_KEY] } },
  });
}

export async function getInventoryCounts(): Promise<{
  seriesCount: number;
  episodeCount: number;
  missingEpisodeCount: number;
  sonarrLastSyncedAt: Date | null;
  movieCount: number;
  missingMovieCount: number;
  radarrLastSyncedAt: Date | null;
}> {
  const [
    seriesCount,
    episodeCount,
    missingEpisodeCount,
    latestSeries,
    movieCount,
    missingMovieCount,
    latestMovie,
    syncTimestamps,
  ] = await Promise.all([
    prisma.arrSeries.count(),
    prisma.arrEpisode.count(),
    prisma.arrEpisode.count({
      where: { monitored: true, hasFile: false, series: { monitored: true } },
    }),
    prisma.arrSeries.findFirst({ orderBy: { syncedAt: "desc" }, select: { syncedAt: true } }),
    prisma.arrMovie.count(),
    prisma.arrMovie.count({ where: { monitored: true, hasFile: false } }),
    prisma.arrMovie.findFirst({ orderBy: { syncedAt: "desc" }, select: { syncedAt: true } }),
    prisma.config.findMany({
      where: { key: { in: [SONARR_LAST_SYNCED_AT_KEY, RADARR_LAST_SYNCED_AT_KEY] } },
      select: { key: true, value: true },
    }),
  ]);
  const tsMap = new Map(syncTimestamps.map((row) => [row.key, row.value]));
  return {
    seriesCount,
    episodeCount,
    missingEpisodeCount,
    sonarrLastSyncedAt: maxSyncTimestamp(
      latestSeries?.syncedAt ?? null,
      tsMap.get(SONARR_LAST_SYNCED_AT_KEY)
    ),
    movieCount,
    missingMovieCount,
    radarrLastSyncedAt: maxSyncTimestamp(
      latestMovie?.syncedAt ?? null,
      tsMap.get(RADARR_LAST_SYNCED_AT_KEY)
    ),
  };
}
