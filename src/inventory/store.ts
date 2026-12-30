import { prisma } from "@/lib/db";
import { parseAliases } from "@/lib/title-search-terms";
import {
  arrMovieToTmdbData,
  arrSeriesToSonarrShow,
  mapMovieRow,
  mapSeriesRow,
  maxSyncTimestamp,
  parseSeriesType,
} from "./store-mappers";
import {
  clearRadarrSnapshot,
  clearSonarrSnapshot,
  RADARR_LAST_SYNCED_AT_KEY,
  RADARR_PAYLOAD_HASH_KEY,
  replaceRadarrSnapshot,
  replaceSonarrSnapshot,
  SONARR_LAST_SYNCED_AT_KEY,
  SONARR_PAYLOAD_HASH_KEY,
} from "./store-delta";
import type {
  InventoryEpisodeSnapshot,
  InventoryMovieSnapshot,
  InventorySeriesSnapshot,
  InventoryTargetsResponse,
} from "./types";

export {
  arrMovieToTmdbData,
  arrSeriesToSonarrShow,
  clearRadarrSnapshot,
  clearSonarrSnapshot,
  RADARR_LAST_SYNCED_AT_KEY,
  RADARR_PAYLOAD_HASH_KEY,
  replaceRadarrSnapshot,
  replaceSonarrSnapshot,
  SONARR_LAST_SYNCED_AT_KEY,
  SONARR_PAYLOAD_HASH_KEY,
};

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

/**
 * Lightweight Arr target index for UI selectors (`MatchDebugger`, `/rulesets` autocomplete).
 * Reads only IDs & display titles from `ArrSeries` / `ArrMovie` with zero episode joins or
 * catalogue queries.
 */
export async function listInventoryTargets(options?: {
  type?: "all" | "series" | "movies";
}): Promise<InventoryTargetsResponse> {
  const type = options?.type ?? "all";
  const [series, movies] = await Promise.all([
    type === "movies"
      ? Promise.resolve([])
      : prisma.arrSeries
          .findMany({
            select: { tvdbId: true, title: true, monitored: true },
            orderBy: { title: "asc" },
          })
          .catch(() => []),
    type === "series"
      ? Promise.resolve([])
      : prisma.arrMovie
          .findMany({
            select: { tmdbId: true, title: true, year: true, monitored: true },
            orderBy: { title: "asc" },
          })
          .catch(() => []),
  ]);
  return { mode: "targets", series, movies };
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
