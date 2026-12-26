import { prisma } from "@/lib/db";
import { createProcessSingleton } from "@/lib/process-singleton";
import type { HttpRequestBudget } from "@/lib/fetch-retry";
import type { SonarrSeriesMetadata, SonarrShow } from "./sonarr-metadata";
import type { TmdbMovieData } from "@/types";
import type { SeriesLookupInput } from "./types";

export interface LiveArrMetadataFallback {
  getLiveSeries(tvdbId: number, budget?: HttpRequestBudget): Promise<SonarrShow | null>;
  findLiveSeriesTvdbId(
    input: SeriesLookupInput,
    budget?: HttpRequestBudget
  ): Promise<number | null>;
  getLiveMovie(
    tmdbId: number | null,
    imdbId: string | null,
    budget?: HttpRequestBudget
  ): Promise<TmdbMovieData | null>;
}

const fallbackState = createProcessSingleton<{ fallback: LiveArrMetadataFallback | null }>(
  "metadata.liveArrFallback",
  () => ({ fallback: null })
);

/**
 * Dependency-inversion hook registered by Pillar 2 (`src/inventory/arr-metadata-bridge.ts`)
 * so Pillar 1 (`src/metadata/`) never imports Pillar 2 directly.
 */
export function registerLiveArrMetadataFallback(fallback: LiveArrMetadataFallback): void {
  fallbackState.fallback = fallback;
}

export function getLiveArrMetadataFallback(): LiveArrMetadataFallback | null {
  return fallbackState.fallback;
}

function parseAliases(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

function normalizeImdb(imdbId?: string | null): string | null {
  if (!imdbId) return null;
  const trimmed = imdbId.trim().toLowerCase();
  if (/^tt\d+$/.test(trimmed)) return trimmed;
  if (/^\d+$/.test(trimmed)) return `tt${trimmed}`;
  return null;
}

/** Read persistent `ArrSeries` + `ArrEpisode` snapshot rows directly via `@/lib/db`. */
export async function readArrSeriesSnapshotForMetadata(tvdbId: number): Promise<SonarrShow | null> {
  try {
    const row = await prisma.arrSeries.findUnique({
      where: { tvdbId },
      include: { episodes: { orderBy: [{ seasonNumber: "asc" }, { episodeNumber: "asc" }] } },
    });
    if (!row) return null;
    const series: SonarrSeriesMetadata = {
      sonarrId: row.sonarrId,
      tvdbId: row.tvdbId,
      title: row.title,
      aliases: parseAliases(row.aliasesJson),
      monitored: row.monitored,
      seriesType:
        row.seriesType === "daily" || row.seriesType === "anime" ? row.seriesType : "standard",
      ...(row.imdbId ? { imdbId: row.imdbId } : {}),
      ...(row.tmdbId !== null ? { tmdbId: row.tmdbId } : {}),
      ...(row.tvMazeId !== null ? { tvMazeId: row.tvMazeId } : {}),
      ...(row.tvRageId !== null ? { tvRageId: row.tvRageId } : {}),
    };
    return {
      series,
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
  } catch {
    return null;
  }
}

/** Resolve TVDB ID from persistent `ArrSeries` external IDs directly via `@/lib/db`. */
export async function findArrSeriesTvdbIdByExternalId(
  input: SeriesLookupInput
): Promise<number | null> {
  const conditions: Array<Record<string, unknown>> = [];
  const imdb = normalizeImdb(input.imdbId);
  if (imdb) conditions.push({ imdbId: imdb });
  if (input.tmdbId && Number.isSafeInteger(input.tmdbId) && input.tmdbId > 0) {
    conditions.push({ tmdbId: input.tmdbId });
  }
  if (input.tvMazeId && Number.isSafeInteger(input.tvMazeId) && input.tvMazeId > 0) {
    conditions.push({ tvMazeId: input.tvMazeId });
  }
  if (input.tvRageId && Number.isSafeInteger(input.tvRageId) && input.tvRageId > 0) {
    conditions.push({ tvRageId: input.tvRageId });
  }
  if (conditions.length === 0) return null;
  try {
    const found = await prisma.arrSeries.findFirst({
      where: { OR: conditions },
      select: { tvdbId: true },
    });
    return found?.tvdbId ?? null;
  } catch {
    return null;
  }
}

/** Read persistent `ArrMovie` snapshot row directly via `@/lib/db`. */
export async function readArrMovieSnapshotForMetadata(
  tmdbId: number | null,
  imdbId: string | null
): Promise<TmdbMovieData | null> {
  try {
    const normalizedImdb = normalizeImdb(imdbId);
    const row =
      tmdbId !== null && Number.isSafeInteger(tmdbId) && tmdbId > 0
        ? await prisma.arrMovie.findUnique({ where: { tmdbId } })
        : normalizedImdb
          ? await prisma.arrMovie.findFirst({ where: { imdbId: normalizedImdb } })
          : null;
    if (!row) return null;
    return {
      tmdbId: row.tmdbId,
      imdbId: row.imdbId,
      title: row.originalTitle || row.title,
      germanTitle: row.title,
      aliases: parseAliases(row.aliasesJson),
      productionYear: row.year,
      runtime: row.runtimeMinutes,
      releaseDate: row.year ? `${row.year}-01-01` : null,
    };
  } catch {
    return null;
  }
}
