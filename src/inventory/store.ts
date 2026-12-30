import { prisma } from "@/lib/db";
import { matchesArrTagFilter, readArrTagFilter } from "@/lib/arr-tag-filter";
import { getSetting } from "@/lib/settings";
import { parseAliases } from "@/lib/title-search-terms";
import {
  arrMovieToTmdbData,
  arrSeriesToSonarrShow,
  mapMovieRow,
  mapSeriesRow,
  maxSyncTimestamp,
  parseSeriesType,
  parseStringArrayJson,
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
  tagFilter?: readonly string[];
}): Promise<InventorySeriesSnapshot[]> {
  try {
    const rows = await prisma.arrSeries.findMany({
      where: options?.monitoredOnly ? { monitored: true } : undefined,
      include: options?.includeEpisodes
        ? { episodes: { orderBy: [{ seasonNumber: "asc" }, { episodeNumber: "asc" }] } }
        : undefined,
      orderBy: { title: "asc" },
    });
    const mapped = rows.map((row) => mapSeriesRow(row));
    return options?.tagFilter?.length
      ? mapped.filter((row) => matchesArrTagFilter(row.tags, options.tagFilter))
      : mapped;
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

export async function listWantedArrEpisodes(options?: {
  includeCutoffUnmet?: boolean;
  tagFilter?: readonly string[];
}): Promise<
  Array<{ series: Omit<InventorySeriesSnapshot, "episodes">; episode: InventoryEpisodeSnapshot }>
> {
  try {
    const includeCutoffUnmet =
      options?.includeCutoffUnmet !== undefined
        ? options.includeCutoffUnmet
        : (await getSetting("inventory.includeCutoffUnmet").catch(() => null)) === "true";
    const tagFilter =
      options?.tagFilter !== undefined
        ? options.tagFilter
        : readArrTagFilter(await getSetting("integration.sonarr.tagFilter").catch(() => null));
    const rows = await prisma.arrEpisode.findMany({
      where: {
        monitored: true,
        series: { monitored: true },
        ...(includeCutoffUnmet
          ? { OR: [{ hasFile: false }, { cutoffUnmet: true }] }
          : { hasFile: false }),
      },
      include: { series: true },
      orderBy: [{ seriesTvdbId: "asc" }, { seasonNumber: "asc" }, { episodeNumber: "asc" }],
    });
    const results: Array<{
      series: Omit<InventorySeriesSnapshot, "episodes">;
      episode: InventoryEpisodeSnapshot;
    }> = [];
    for (const row of rows) {
      const seriesTags = parseStringArrayJson(row.series.tagsJson);
      if (!matchesArrTagFilter(seriesTags, tagFilter)) continue;
      results.push({
        series: {
          tvdbId: row.series.tvdbId,
          sonarrId: row.series.sonarrId,
          title: row.series.title,
          aliases: parseAliases(row.series.aliasesJson),
          tags: seriesTags,
          qualityProfileId: row.series.qualityProfileId,
          languageProfileId: row.series.languageProfileId,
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
          sceneSeasonNumber: row.sceneSeasonNumber,
          sceneEpisodeNumber: row.sceneEpisodeNumber,
          sceneAbsoluteEpisodeNumber: row.sceneAbsoluteEpisodeNumber,
          title: row.title,
          airDate: row.airDate,
          airDateUtc: row.airDateUtc,
          runtimeMinutes: row.runtimeMinutes,
          monitored: row.monitored,
          hasFile: row.hasFile,
          cutoffUnmet: row.cutoffUnmet,
          currentQuality: row.currentQuality,
          currentLanguages: parseStringArrayJson(row.currentLanguagesJson),
          syncedAt: row.syncedAt,
        },
      });
    }
    return results;
  } catch {
    return [];
  }
}

export async function listArrMovieSnapshots(options?: {
  monitoredOnly?: boolean;
  missingOnly?: boolean;
  includeCutoffUnmet?: boolean;
  excludeUnreleased?: boolean;
  tagFilter?: readonly string[];
}): Promise<InventoryMovieSnapshot[]> {
  try {
    const includeCutoffUnmet =
      options?.includeCutoffUnmet !== undefined
        ? options.includeCutoffUnmet
        : options?.missingOnly
          ? (await getSetting("inventory.includeCutoffUnmet").catch(() => null)) === "true"
          : false;
    const tagFilter =
      options?.tagFilter !== undefined
        ? options.tagFilter
        : options?.missingOnly
          ? readArrTagFilter(await getSetting("integration.radarr.tagFilter").catch(() => null))
          : [];
    const rows = await prisma.arrMovie.findMany({
      where: {
        ...(options?.monitoredOnly ? { monitored: true } : {}),
        ...(options?.missingOnly
          ? includeCutoffUnmet
            ? { OR: [{ hasFile: false }, { cutoffUnmet: true }] }
            : { hasFile: false }
          : {}),
        ...(options?.excludeUnreleased ? { isAvailable: true } : {}),
      },
      orderBy: { title: "asc" },
    });
    const mapped = rows.map(mapMovieRow);
    return tagFilter.length > 0
      ? mapped.filter((row) => matchesArrTagFilter(row.tags, tagFilter))
      : mapped;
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
