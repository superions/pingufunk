import { prisma } from "@/lib/db";
import { writesEnabled } from "@/lib/write-gate";
import type { SonarrShow } from "@/services/sonarr-provider";
import type { SonarrEpisodeMetadata, SonarrSeriesMetadata } from "@/services/sonarr-metadata";
import type { RadarrLibraryMovie } from "@/services/radarr-provider";
import type { TmdbMovieData } from "@/types";
import type {
  InventoryEpisodeSnapshot,
  InventoryMovieSnapshot,
  InventorySeriesSnapshot,
} from "./types";

function parseAliases(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(
          (value): value is string => typeof value === "string" && value.trim().length > 0
        )
      : [];
  } catch {
    return [];
  }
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
      aliases: row.aliases,
    },
    episodes: row.episodes.map((ep) => ({
      sonarrId: ep.sonarrEpisodeId,
      seriesId: row.sonarrId,
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      title: ep.title,
      aired: ep.airDateUtc,
      ...(ep.airDate ? { airedDay: ep.airDate } : {}),
      expectedRuntimeSeconds: ep.runtimeMinutes !== null ? ep.runtimeMinutes * 60 : null,
      monitored: ep.monitored,
      hasFile: ep.hasFile,
    })),
  };
}

function mapSeriesRow(row: {
  tvdbId: number;
  sonarrId: number;
  title: string;
  aliasesJson: string;
  monitored: boolean;
  syncedAt: Date;
  episodes?: Array<{
    sonarrEpisodeId: number;
    seriesTvdbId: number;
    seasonNumber: number;
    episodeNumber: number;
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
    monitored: row.monitored,
    hasFile: row.hasFile,
    syncedAt: row.syncedAt,
  };
}

export async function getArrSeriesSnapshot(
  tvdbId: number
): Promise<InventorySeriesSnapshot | null> {
  if (!Number.isSafeInteger(tvdbId) || tvdbId <= 0) return null;
  try {
    const row = await prisma.arrSeries.findUnique({
      where: { tvdbId },
      include: { episodes: { orderBy: [{ seasonNumber: "asc" }, { episodeNumber: "asc" }] } },
    });
    return row ? mapSeriesRow(row) : null;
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
        monitored: row.series.monitored,
        syncedAt: row.series.syncedAt,
      },
      episode: {
        sonarrEpisodeId: row.sonarrEpisodeId,
        seriesTvdbId: row.seriesTvdbId,
        seasonNumber: row.seasonNumber,
        episodeNumber: row.episodeNumber,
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

export async function getArrMovieSnapshot(
  tmdbId: number | null,
  imdbId: string | null
): Promise<InventoryMovieSnapshot | null> {
  try {
    if (tmdbId !== null && Number.isSafeInteger(tmdbId) && tmdbId > 0) {
      const row = await prisma.arrMovie.findUnique({ where: { tmdbId } });
      if (row) return mapMovieRow(row);
    }
    if (imdbId) {
      const row = await prisma.arrMovie.findFirst({ where: { imdbId } });
      if (row) return mapMovieRow(row);
    }
    return null;
  } catch {
    return null;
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

/**
 * Atomically replace the read-only Sonarr snapshot. Never writes when PINGUFUNK_WRITES_ENABLED=0.
 * Optional `retainTvdbIds` keeps previously synced rows for series whose per-series fetch failed.
 */
export async function replaceSonarrSnapshot(
  items: Array<{ series: SonarrSeriesMetadata; episodes: SonarrEpisodeMetadata[] }>,
  syncedAt = new Date(),
  options?: { retainTvdbIds?: number[] }
): Promise<void> {
  if (!writesEnabled()) return;
  await prisma.$transaction(async (tx) => {
    const keepTvdbIds = [
      ...new Set([...items.map((item) => item.series.tvdbId), ...(options?.retainTvdbIds ?? [])]),
    ];
    if (keepTvdbIds.length === 0) {
      await tx.arrSeries.deleteMany();
      return;
    }
    await tx.arrSeries.deleteMany({ where: { tvdbId: { notIn: keepTvdbIds } } });
    for (const { series, episodes } of items) {
      await tx.arrSeries.upsert({
        where: { tvdbId: series.tvdbId },
        create: {
          tvdbId: series.tvdbId,
          sonarrId: series.sonarrId,
          title: series.title,
          aliasesJson: JSON.stringify(series.aliases ?? []),
          monitored: series.monitored,
          syncedAt,
        },
        update: {
          sonarrId: series.sonarrId,
          title: series.title,
          aliasesJson: JSON.stringify(series.aliases ?? []),
          monitored: series.monitored,
          syncedAt,
        },
      });
      const episodeIds = episodes.map((ep) => ep.sonarrId);
      if (episodeIds.length === 0) {
        await tx.arrEpisode.deleteMany({ where: { seriesTvdbId: series.tvdbId } });
      } else {
        await tx.arrEpisode.deleteMany({
          where: { seriesTvdbId: series.tvdbId, sonarrEpisodeId: { notIn: episodeIds } },
        });
      }
      for (const ep of episodes) {
        const runtimeMinutes =
          ep.expectedRuntimeSeconds !== null ? Math.round(ep.expectedRuntimeSeconds / 60) : null;
        await tx.arrEpisode.upsert({
          where: { sonarrEpisodeId: ep.sonarrId },
          create: {
            sonarrEpisodeId: ep.sonarrId,
            seriesTvdbId: series.tvdbId,
            seasonNumber: ep.seasonNumber,
            episodeNumber: ep.episodeNumber,
            title: ep.title,
            airDate: ep.airedDay ?? null,
            airDateUtc: ep.aired,
            runtimeMinutes,
            monitored: ep.monitored,
            hasFile: ep.hasFile,
            syncedAt,
          },
          update: {
            seriesTvdbId: series.tvdbId,
            seasonNumber: ep.seasonNumber,
            episodeNumber: ep.episodeNumber,
            title: ep.title,
            airDate: ep.airedDay ?? null,
            airDateUtc: ep.aired,
            runtimeMinutes,
            monitored: ep.monitored,
            hasFile: ep.hasFile,
            syncedAt,
          },
        });
      }
    }
  });
}

export async function clearSonarrSnapshot(): Promise<void> {
  if (!writesEnabled()) return;
  await prisma.arrSeries.deleteMany();
}

/** Atomically replace the read-only Radarr snapshot. Never writes when PINGUFUNK_WRITES_ENABLED=0. */
export async function replaceRadarrSnapshot(
  movies: RadarrLibraryMovie[],
  syncedAt = new Date()
): Promise<void> {
  if (!writesEnabled()) return;
  await prisma.$transaction(async (tx) => {
    const tmdbIds = movies.map((movie) => movie.tmdbId);
    if (tmdbIds.length === 0) {
      await tx.arrMovie.deleteMany();
      return;
    }
    await tx.arrMovie.deleteMany({ where: { tmdbId: { notIn: tmdbIds } } });
    for (const movie of movies) {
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
  });
}

export async function clearRadarrSnapshot(): Promise<void> {
  if (!writesEnabled()) return;
  await prisma.arrMovie.deleteMany();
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
  ]);
  return {
    seriesCount,
    episodeCount,
    missingEpisodeCount,
    sonarrLastSyncedAt: latestSeries?.syncedAt ?? null,
    movieCount,
    missingMovieCount,
    radarrLastSyncedAt: latestMovie?.syncedAt ?? null,
  };
}
