import { createHash } from "node:crypto";
import { parseAliases } from "@/lib/title-search-terms";
import type { SonarrShow } from "@/inventory/sonarr-provider";
import type { SonarrEpisodeMetadata, SonarrSeriesMetadata } from "@/metadata/sonarr-metadata";
import type { RadarrLibraryMovie } from "@/inventory/radarr-provider";
import type { TmdbMovieData } from "@/types";
import type { InventoryMovieSnapshot, InventorySeriesSnapshot } from "./types";

export function parseSeriesType(raw: string | undefined): "standard" | "daily" | "anime" {
  return raw === "daily" || raw === "anime" ? raw : "standard";
}

export function maxSyncTimestamp(rowDate: Date | null, configIso: string | undefined): Date | null {
  const parsed = configIso ? Date.parse(configIso) : Number.NaN;
  const configDate = Number.isFinite(parsed) ? new Date(parsed) : null;
  if (!rowDate) return configDate;
  if (!configDate) return rowDate;
  return configDate.getTime() > rowDate.getTime() ? configDate : rowDate;
}

export function parseStringArrayJson(raw: string | null | undefined): string[] {
  return parseAliases(raw);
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
      qualityProfileId: row.qualityProfileId ?? null,
      languageProfileId: row.languageProfileId ?? null,
      tags: row.tags ?? [],
      aliases: row.aliases,
    },
    episodes: row.episodes.map((ep) => ({
      sonarrId: ep.sonarrEpisodeId,
      seriesId: row.sonarrId,
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      ...(ep.absoluteEpisodeNumber != null
        ? { absoluteEpisodeNumber: ep.absoluteEpisodeNumber }
        : {}),
      ...(ep.sceneSeasonNumber != null ? { sceneSeasonNumber: ep.sceneSeasonNumber } : {}),
      ...(ep.sceneEpisodeNumber != null ? { sceneEpisodeNumber: ep.sceneEpisodeNumber } : {}),
      ...(ep.sceneAbsoluteEpisodeNumber != null
        ? { sceneAbsoluteEpisodeNumber: ep.sceneAbsoluteEpisodeNumber }
        : {}),
      title: ep.title,
      aired: ep.airDateUtc,
      ...(ep.airDate ? { airedDay: ep.airDate } : {}),
      expectedRuntimeSeconds: ep.runtimeMinutes !== null ? ep.runtimeMinutes * 60 : null,
      monitored: ep.monitored,
      hasFile: ep.hasFile,
      cutoffUnmet: ep.cutoffUnmet === true,
      currentQuality: ep.currentQuality ?? null,
      currentLanguages: ep.currentLanguages ?? [],
    })),
  };
}

export interface DbSeriesRowLike {
  tvdbId: number;
  sonarrId: number;
  title: string;
  aliasesJson: string;
  tagsJson: string;
  qualityProfileId: number | null;
  languageProfileId: number | null;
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
    sceneSeasonNumber: number | null;
    sceneEpisodeNumber: number | null;
    sceneAbsoluteEpisodeNumber: number | null;
    title: string;
    airDate: string | null;
    airDateUtc: Date | null;
    runtimeMinutes: number | null;
    monitored: boolean;
    hasFile: boolean;
    cutoffUnmet: boolean;
    currentQuality: string | null;
    currentLanguagesJson: string;
    syncedAt: Date;
  }>;
}

export interface DbMovieRowLike {
  tmdbId: number;
  radarrId: number;
  imdbId: string | null;
  title: string;
  originalTitle: string;
  aliasesJson: string;
  tagsJson: string;
  qualityProfileId: number | null;
  minimumAvailability: string | null;
  isAvailable: boolean;
  year: number | null;
  runtimeMinutes: number | null;
  monitored: boolean;
  hasFile: boolean;
  cutoffUnmet: boolean;
  currentQuality: string | null;
  currentLanguagesJson: string;
  syncedAt: Date;
}

export function mapSeriesRow(row: DbSeriesRowLike): InventorySeriesSnapshot {
  return {
    tvdbId: row.tvdbId,
    sonarrId: row.sonarrId,
    title: row.title,
    aliases: parseAliases(row.aliasesJson),
    tags: parseStringArrayJson(row.tagsJson),
    qualityProfileId: row.qualityProfileId,
    languageProfileId: row.languageProfileId,
    seriesType: parseSeriesType(row.seriesType),
    imdbId: row.imdbId,
    tmdbId: row.tmdbId,
    tvMazeId: row.tvMazeId,
    tvRageId: row.tvRageId,
    monitored: row.monitored,
    syncedAt: row.syncedAt,
    episodes: (row.episodes ?? []).map((ep) => ({
      sonarrEpisodeId: ep.sonarrEpisodeId,
      seriesTvdbId: ep.seriesTvdbId,
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      absoluteEpisodeNumber: ep.absoluteEpisodeNumber,
      sceneSeasonNumber: ep.sceneSeasonNumber,
      sceneEpisodeNumber: ep.sceneEpisodeNumber,
      sceneAbsoluteEpisodeNumber: ep.sceneAbsoluteEpisodeNumber,
      title: ep.title,
      airDate: ep.airDate,
      airDateUtc: ep.airDateUtc,
      runtimeMinutes: ep.runtimeMinutes,
      monitored: ep.monitored,
      hasFile: ep.hasFile,
      cutoffUnmet: ep.cutoffUnmet,
      currentQuality: ep.currentQuality,
      currentLanguages: parseStringArrayJson(ep.currentLanguagesJson),
      syncedAt: ep.syncedAt,
    })),
  };
}

export function mapMovieRow(row: DbMovieRowLike): InventoryMovieSnapshot {
  return {
    tmdbId: row.tmdbId,
    radarrId: row.radarrId,
    imdbId: row.imdbId,
    title: row.title,
    originalTitle: row.originalTitle,
    aliases: parseAliases(row.aliasesJson),
    tags: parseStringArrayJson(row.tagsJson),
    qualityProfileId: row.qualityProfileId,
    minimumAvailability: row.minimumAvailability,
    isAvailable: row.isAvailable,
    year: row.year,
    runtimeMinutes: row.runtimeMinutes,
    monitored: row.monitored,
    hasFile: row.hasFile,
    cutoffUnmet: row.cutoffUnmet,
    currentQuality: row.currentQuality,
    currentLanguages: parseStringArrayJson(row.currentLanguagesJson),
    syncedAt: row.syncedAt,
  };
}

interface CanonicalEpisodeFingerprintInput {
  sonarrEpisodeId: number;
  seasonNumber: number;
  episodeNumber: number;
  absoluteEpisodeNumber: number | null;
  sceneSeasonNumber: number | null;
  sceneEpisodeNumber: number | null;
  sceneAbsoluteEpisodeNumber: number | null;
  title: string;
  airDate: string | null;
  airDateUtcMs: number | null;
  runtimeMinutes: number | null;
  monitored: boolean;
  hasFile: boolean;
  cutoffUnmet: boolean;
  currentQuality: string | null;
  currentLanguages: readonly string[];
}

interface CanonicalSeriesFingerprintInput {
  tvdbId: number;
  sonarrId: number;
  title: string;
  aliases: readonly string[];
  tags: readonly string[];
  qualityProfileId: number | null;
  languageProfileId: number | null;
  seriesType: "standard" | "daily" | "anime";
  imdbId: string | null;
  tmdbId: number | null;
  tvMazeId: number | null;
  tvRageId: number | null;
  monitored: boolean;
  episodes: readonly CanonicalEpisodeFingerprintInput[];
}

function hashCanonicalSeries(input: CanonicalSeriesFingerprintInput): string {
  const hasher = createHash("sha256");
  hasher.update(
    JSON.stringify([
      input.tvdbId,
      input.sonarrId,
      input.title,
      input.aliases,
      input.tags,
      input.qualityProfileId,
      input.languageProfileId,
      input.seriesType,
      input.imdbId,
      input.tmdbId,
      input.tvMazeId,
      input.tvRageId,
      input.monitored,
    ])
  );
  hasher.update("\n");
  const deduped = [...new Map(input.episodes.map((ep) => [ep.sonarrEpisodeId, ep])).values()].sort(
    (a, b) => a.sonarrEpisodeId - b.sonarrEpisodeId
  );
  for (const ep of deduped) {
    hasher.update(
      JSON.stringify([
        ep.sonarrEpisodeId,
        ep.seasonNumber,
        ep.episodeNumber,
        ep.absoluteEpisodeNumber,
        ep.sceneSeasonNumber,
        ep.sceneEpisodeNumber,
        ep.sceneAbsoluteEpisodeNumber,
        ep.title,
        ep.airDate,
        ep.airDateUtcMs,
        ep.runtimeMinutes,
        ep.monitored,
        ep.hasFile,
        ep.cutoffUnmet,
        ep.currentQuality,
        ep.currentLanguages,
      ])
    );
    hasher.update("\n");
  }
  return hasher.digest("hex");
}

export function fingerprintIncomingSonarrShow(item: {
  series: SonarrSeriesMetadata;
  episodes: readonly SonarrEpisodeMetadata[];
}): string {
  return hashCanonicalSeries({
    tvdbId: item.series.tvdbId,
    sonarrId: item.series.sonarrId,
    title: item.series.title,
    aliases: item.series.aliases ?? [],
    tags: item.series.tags ?? [],
    qualityProfileId: item.series.qualityProfileId ?? null,
    languageProfileId: item.series.languageProfileId ?? null,
    seriesType: parseSeriesType(item.series.seriesType),
    imdbId: item.series.imdbId ?? null,
    tmdbId: item.series.tmdbId ?? null,
    tvMazeId: item.series.tvMazeId ?? null,
    tvRageId: item.series.tvRageId ?? null,
    monitored: item.series.monitored,
    episodes: item.episodes.map((ep) => ({
      sonarrEpisodeId: ep.sonarrId,
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      absoluteEpisodeNumber: ep.absoluteEpisodeNumber ?? null,
      sceneSeasonNumber: ep.sceneSeasonNumber ?? null,
      sceneEpisodeNumber: ep.sceneEpisodeNumber ?? null,
      sceneAbsoluteEpisodeNumber: ep.sceneAbsoluteEpisodeNumber ?? null,
      title: ep.title,
      airDate: ep.airedDay ?? null,
      airDateUtcMs: ep.aired ? ep.aired.getTime() : null,
      runtimeMinutes:
        ep.expectedRuntimeSeconds !== null ? Math.round(ep.expectedRuntimeSeconds / 60) : null,
      monitored: ep.monitored,
      hasFile: ep.hasFile,
      cutoffUnmet: ep.cutoffUnmet === true,
      currentQuality: ep.currentQuality ?? null,
      currentLanguages: ep.currentLanguages ?? [],
    })),
  });
}

export function fingerprintDbSeriesRow(row: Omit<DbSeriesRowLike, "syncedAt">): string {
  return hashCanonicalSeries({
    tvdbId: row.tvdbId,
    sonarrId: row.sonarrId,
    title: row.title,
    aliases: parseAliases(row.aliasesJson),
    tags: parseStringArrayJson(row.tagsJson),
    qualityProfileId: row.qualityProfileId,
    languageProfileId: row.languageProfileId,
    seriesType: parseSeriesType(row.seriesType),
    imdbId: row.imdbId,
    tmdbId: row.tmdbId,
    tvMazeId: row.tvMazeId,
    tvRageId: row.tvRageId,
    monitored: row.monitored,
    episodes: (row.episodes ?? []).map((ep) => ({
      sonarrEpisodeId: ep.sonarrEpisodeId,
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      absoluteEpisodeNumber: ep.absoluteEpisodeNumber,
      sceneSeasonNumber: ep.sceneSeasonNumber,
      sceneEpisodeNumber: ep.sceneEpisodeNumber,
      sceneAbsoluteEpisodeNumber: ep.sceneAbsoluteEpisodeNumber,
      title: ep.title,
      airDate: ep.airDate,
      airDateUtcMs: ep.airDateUtc ? ep.airDateUtc.getTime() : null,
      runtimeMinutes: ep.runtimeMinutes,
      monitored: ep.monitored,
      hasFile: ep.hasFile,
      cutoffUnmet: ep.cutoffUnmet,
      currentQuality: ep.currentQuality,
      currentLanguages: parseStringArrayJson(ep.currentLanguagesJson),
    })),
  });
}

interface CanonicalMovieFingerprintInput {
  tmdbId: number;
  radarrId: number;
  imdbId: string | null;
  title: string;
  originalTitle: string;
  aliases: readonly string[];
  tags: readonly string[];
  qualityProfileId: number | null;
  minimumAvailability: string | null;
  isAvailable: boolean;
  year: number | null;
  runtimeMinutes: number | null;
  monitored: boolean;
  hasFile: boolean;
  cutoffUnmet: boolean;
  currentQuality: string | null;
  currentLanguages: readonly string[];
}

function hashCanonicalMovie(movie: CanonicalMovieFingerprintInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        movie.tmdbId,
        movie.radarrId,
        movie.imdbId,
        movie.title,
        movie.originalTitle,
        movie.aliases,
        movie.tags,
        movie.qualityProfileId,
        movie.minimumAvailability,
        movie.isAvailable,
        movie.year,
        movie.runtimeMinutes,
        movie.monitored,
        movie.hasFile,
        movie.cutoffUnmet,
        movie.currentQuality,
        movie.currentLanguages,
      ])
    )
    .digest("hex");
}

export function fingerprintIncomingRadarrMovie(movie: RadarrLibraryMovie): string {
  return hashCanonicalMovie({
    tmdbId: movie.tmdbId,
    radarrId: movie.radarrId,
    imdbId: movie.imdbId,
    title: movie.title,
    originalTitle: movie.originalTitle,
    aliases: movie.aliases,
    tags: movie.tags ?? [],
    qualityProfileId: movie.qualityProfileId ?? null,
    minimumAvailability: movie.minimumAvailability ?? null,
    isAvailable: movie.isAvailable ?? true,
    year: movie.year,
    runtimeMinutes: movie.runtimeMinutes,
    monitored: movie.monitored,
    hasFile: movie.hasFile,
    cutoffUnmet: movie.cutoffUnmet === true,
    currentQuality: movie.currentQuality ?? null,
    currentLanguages: movie.currentLanguages ?? [],
  });
}

export function fingerprintDbMovieRow(row: Omit<DbMovieRowLike, "syncedAt">): string {
  return hashCanonicalMovie({
    tmdbId: row.tmdbId,
    radarrId: row.radarrId,
    imdbId: row.imdbId,
    title: row.title,
    originalTitle: row.originalTitle,
    aliases: parseAliases(row.aliasesJson),
    tags: parseStringArrayJson(row.tagsJson),
    qualityProfileId: row.qualityProfileId,
    minimumAvailability: row.minimumAvailability,
    isAvailable: row.isAvailable,
    year: row.year,
    runtimeMinutes: row.runtimeMinutes,
    monitored: row.monitored,
    hasFile: row.hasFile,
    cutoffUnmet: row.cutoffUnmet,
    currentQuality: row.currentQuality,
    currentLanguages: parseStringArrayJson(row.currentLanguagesJson),
  });
}

/** Streaming SHA-256 hash over Sonarr library items without allocating a monolithic JSON string. */
export function hashSonarrPayloadStream(
  items: ReadonlyArray<{
    series: SonarrSeriesMetadata;
    episodes: readonly SonarrEpisodeMetadata[];
  }>
): string {
  const hasher = createHash("sha256");
  const sorted = [...items].sort((a, b) => a.series.tvdbId - b.series.tvdbId);
  hasher.update(`sonarr:v3:${sorted.length}\n`);
  for (const item of sorted) {
    hasher.update(String(item.series.tvdbId));
    hasher.update(":");
    hasher.update(fingerprintIncomingSonarrShow(item));
    hasher.update("\n");
  }
  return hasher.digest("hex");
}

/** Streaming SHA-256 hash over Radarr library items without allocating a monolithic JSON string. */
export function hashRadarrPayloadStream(movies: readonly RadarrLibraryMovie[]): string {
  const hasher = createHash("sha256");
  const sorted = [...new Map(movies.map((m) => [m.tmdbId, m])).values()].sort(
    (a, b) => a.tmdbId - b.tmdbId
  );
  hasher.update(`radarr:v3:${sorted.length}\n`);
  for (const movie of sorted) {
    hasher.update(String(movie.tmdbId));
    hasher.update(":");
    hasher.update(fingerprintIncomingRadarrMovie(movie));
    hasher.update("\n");
  }
  return hasher.digest("hex");
}
