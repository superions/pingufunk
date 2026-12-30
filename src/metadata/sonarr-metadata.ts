import { z } from "zod";
import { sourceDay } from "@/lib/content-dates";
import { equivalentEpisodeTitles, isPlaceholderEpisodeTitle } from "@/lib/episode-title";
import type { TvdbData } from "@/types";

class SonarrMetadataError extends Error {
  constructor() {
    super("Sonarr metadata identity or schema is invalid");
  }
}

const positiveId = z.number().int().positive().max(2_147_483_647);
const optionalPositiveId = z.number().int().nonnegative().max(2_147_483_647).nullish();
const optionalNonNegativeInt = z.number().int().nonnegative().max(2_147_483_647).nullish();
const seriesSchema = z.object({
  id: positiveId,
  tvdbId: positiveId,
  title: z.string().trim().min(1),
  monitored: z.boolean().nullish(),
  seriesType: z.string().trim().nullish(),
  imdbId: z.string().trim().max(32).nullish(),
  tmdbId: optionalPositiveId,
  tvMazeId: optionalPositiveId,
  tvRageId: optionalPositiveId,
  qualityProfileId: optionalPositiveId,
  languageProfileId: optionalPositiveId,
  tags: z.array(z.number().int().nonnegative().max(2_147_483_647)).max(256).nullish(),
  seasons: z
    .array(
      z.object({
        seasonNumber: z.number().int().nonnegative().max(2_147_483_647),
        monitored: z.boolean().optional(),
      })
    )
    .max(1000)
    .nullish(),
  alternateTitles: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(1024),
        seasonNumber: z.number().int().min(-1).max(2_147_483_647).nullish(),
        sceneSeasonNumber: z.number().int().min(-1).max(2_147_483_647).nullish(),
        comment: z.string().max(1024).nullish(),
      })
    )
    .max(256)
    .nullish(),
});
const episodeSchema = z.object({
  id: positiveId,
  seriesId: positiveId,
  seasonNumber: z.number().int().nonnegative().max(2_147_483_647),
  episodeNumber: z.number().int().nonnegative().max(2_147_483_647),
  absoluteEpisodeNumber: optionalNonNegativeInt,
  sceneSeasonNumber: optionalNonNegativeInt,
  sceneEpisodeNumber: optionalNonNegativeInt,
  sceneAbsoluteEpisodeNumber: optionalNonNegativeInt,
  title: z.string().trim().nullish(),
  airDateUtc: z.string().nullish(),
  airDate: z.string().nullish(),
  monitored: z.boolean().optional(),
  hasFile: z.boolean().optional(),
  runtime: z.number().int().nonnegative().max(2_147_483_647).nullish(),
});

export type SonarrSeriesType = "standard" | "daily" | "anime";

export interface SonarrSeriesMetadata {
  sonarrId: number;
  tvdbId: number;
  title: string;
  monitored: boolean;
  seriesType?: SonarrSeriesType;
  imdbId?: string | null;
  tmdbId?: number | null;
  tvMazeId?: number | null;
  tvRageId?: number | null;
  qualityProfileId?: number | null;
  languageProfileId?: number | null;
  tagIds?: number[];
  tags?: string[];
  unmonitoredSeasons?: number[];
  /** Only unrestricted series-wide aliases, never season mappings or conditional matches. */
  aliases?: string[];
}

function normalizeSeriesType(value: string | null | undefined): SonarrSeriesType {
  const lowered = value?.trim().toLowerCase();
  if (lowered === "daily" || lowered === "anime") return lowered;
  return "standard";
}

function normalizeImdbId(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  const match = /^(?:tt)?(\d{1,12})$/.exec(trimmed);
  return match ? `tt${match[1]}` : null;
}

function normalizeOptionalId(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export interface SonarrEpisodeMetadata {
  sonarrId: number;
  seriesId: number;
  seasonNumber: number;
  episodeNumber: number;
  absoluteEpisodeNumber?: number | null;
  sceneSeasonNumber?: number | null;
  sceneEpisodeNumber?: number | null;
  sceneAbsoluteEpisodeNumber?: number | null;
  title: string;
  aired: Date | null;
  /** Explicit broadcast calendar day for identity checks; never an RSS instant. */
  airedDay?: string;
  /** EpisodeResource.runtime in minutes, converted once; never Series.runtime. */
  expectedRuntimeSeconds: number | null;
  monitored: boolean;
  hasFile: boolean;
  cutoffUnmet?: boolean;
  currentQuality?: string | null;
  currentLanguages?: string[];
}

/** Local IDs belong to this instance only; TVDB identifies the requested series. Skip malformed rows individually. */
export function parseSonarrSeries(payload: unknown): SonarrSeriesMetadata[] {
  if (!Array.isArray(payload)) throw new SonarrMetadataError();
  const ids = new Set<number>();
  const tvdbIds = new Set<number>();
  const seriesList: SonarrSeriesMetadata[] = [];
  for (const row of payload) {
    const parsed = seriesSchema.safeParse(row);
    if (!parsed.success) continue;
    const series = parsed.data;
    if (ids.has(series.id) || tvdbIds.has(series.tvdbId)) continue;
    ids.add(series.id);
    tvdbIds.add(series.tvdbId);
    seriesList.push({
      sonarrId: series.id,
      tvdbId: series.tvdbId,
      title: series.title,
      monitored: series.monitored === true,
      seriesType: normalizeSeriesType(series.seriesType),
      imdbId: normalizeImdbId(series.imdbId),
      tmdbId: normalizeOptionalId(series.tmdbId),
      tvMazeId: normalizeOptionalId(series.tvMazeId),
      tvRageId: normalizeOptionalId(series.tvRageId),
      qualityProfileId: normalizeOptionalId(series.qualityProfileId),
      languageProfileId: normalizeOptionalId(series.languageProfileId),
      ...(series.tags ? { tagIds: [...new Set(series.tags)] } : {}),
      ...(series.seasons
        ? {
            unmonitoredSeasons: series.seasons
              .filter((season) => season.monitored === false)
              .map((season) => season.seasonNumber),
          }
        : {}),
      ...(series.alternateTitles
        ? {
            aliases: [
              ...new Set(
                series.alternateTitles
                  // Sonarr uses null and -1 for global scope. A condition is
                  // surfaced as a comment ("Limited matching" when unnamed).
                  // The API does not expose that regex, so never promote it.
                  .filter(
                    (alias) =>
                      (alias.seasonNumber ?? -1) === -1 &&
                      (alias.sceneSeasonNumber ?? -1) === -1 &&
                      !alias.comment?.trim()
                  )
                  .map((alias) => alias.title)
              ),
            ],
          }
        : {}),
    });
  }
  return seriesList;
}

/** UTC timestamps only; date-only broadcast days do not prove an RSS instant. */
function parseAired(value: string | null | undefined): Date | null {
  if (!value) return null;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/.exec(
      value
    );
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return null;
  const aired = new Date(value);
  return Number.isFinite(aired.getTime()) ? aired : null;
}

/** Skip malformed, foreign or duplicate episode rows individually instead of aborting the whole series. */
export function parseSonarrEpisodes(payload: unknown, seriesId: number): SonarrEpisodeMetadata[] {
  if (!positiveId.safeParse(seriesId).success || !Array.isArray(payload))
    throw new SonarrMetadataError();
  const ids = new Set<number>();
  const coordinates = new Set<string>();
  const episodes: SonarrEpisodeMetadata[] = [];
  for (const row of payload) {
    const parsed = episodeSchema.safeParse(row);
    if (!parsed.success) continue;
    const episode = parsed.data;
    const coordinate = `${episode.seasonNumber}:${episode.episodeNumber}`;
    if (episode.seriesId !== seriesId || ids.has(episode.id) || coordinates.has(coordinate))
      continue;
    ids.add(episode.id);
    coordinates.add(coordinate);
    episodes.push({
      sonarrId: episode.id,
      seriesId: episode.seriesId,
      seasonNumber: episode.seasonNumber,
      episodeNumber: episode.episodeNumber,
      ...(normalizeOptionalId(episode.absoluteEpisodeNumber) !== null
        ? { absoluteEpisodeNumber: normalizeOptionalId(episode.absoluteEpisodeNumber) }
        : {}),
      ...(typeof episode.sceneSeasonNumber === "number"
        ? { sceneSeasonNumber: episode.sceneSeasonNumber }
        : {}),
      ...(typeof episode.sceneEpisodeNumber === "number"
        ? { sceneEpisodeNumber: episode.sceneEpisodeNumber }
        : {}),
      ...(normalizeOptionalId(episode.sceneAbsoluteEpisodeNumber) !== null
        ? { sceneAbsoluteEpisodeNumber: normalizeOptionalId(episode.sceneAbsoluteEpisodeNumber) }
        : {}),
      title: episode.title ?? "",
      aired: parseAired(episode.airDateUtc),
      ...(sourceDay(episode.airDate) ? { airedDay: sourceDay(episode.airDate) } : {}),
      expectedRuntimeSeconds: episode.runtime ? episode.runtime * 60 : null,
      monitored: episode.monitored === true,
      hasFile: episode.hasFile === true,
    });
  }
  return episodes;
}

export class SonarrUnavailableError extends Error {
  constructor() {
    super("Optional episode metadata unavailable");
  }
}

export interface SonarrShow {
  series: SonarrSeriesMetadata;
  episodes: SonarrEpisodeMetadata[];
}

function coordinate(episode: { seasonNumber: number; episodeNumber: number }): string {
  return `${episode.seasonNumber}:${episode.episodeNumber}`;
}

/** Preserve the authoritative base verbatim; conflicting coordinates cannot become fallbacks. */
export function mergeSonarrShow(
  base: TvdbData | null,
  supplemental: SonarrShow | null
): TvdbData | null {
  if (!supplemental) return base;
  if (base && base.id !== supplemental.series.tvdbId) throw new SonarrUnavailableError();
  const episodes = [...(base?.episodes ?? [])];
  const existingIndex = new Map(episodes.map((episode, idx) => [coordinate(episode), idx]));
  const blocked = new Set(base?.sonarrBlockedCoordinates ?? []);
  for (const episode of supplemental.episodes) {
    const key = coordinate(episode);
    const originalIdx = existingIndex.get(key);
    if (originalIdx !== undefined) {
      const original = episodes[originalIdx];
      // A broadcast day can precede/follow the UTC day; retain the UTC instant for RSS.
      const originalAiredDay = original.aired
        ? new Date(original.aired).toISOString().slice(0, 10)
        : null;
      const airedDay = episode.airedDay ?? episode.aired?.toISOString().slice(0, 10) ?? null;
      const airDateConflicts = Boolean(
        originalAiredDay && airedDay && originalAiredDay !== airedDay
      );
      const isLocalizedGermanBase =
        original.nameLanguage === "de" || base?.episodeNameLanguage === "de";
      // TMDB de-DE episode titles legitimately differ from Sonarr's English TVDB titles on the
      // same verified coordinate; allow cross-language merge ONLY when both share the exact air day.
      const localizedMatch =
        isLocalizedGermanBase &&
        Boolean(originalAiredDay && airedDay && originalAiredDay === airedDay);
      if (
        airDateConflicts ||
        (!localizedMatch &&
          !isPlaceholderEpisodeTitle(original.name, original.episodeNumber) &&
          !isPlaceholderEpisodeTitle(episode.title, episode.episodeNumber) &&
          !equivalentEpisodeTitles(original.name, episode.title))
      ) {
        blocked.add(key);
        continue;
      }
      // Clone entry before augmenting so cached TvdbData episodes are never mutated in place.
      const nextAltNames = [...(original.alternateNames ?? [])];
      if (
        episode.title.trim() &&
        !isPlaceholderEpisodeTitle(episode.title, episode.episodeNumber) &&
        episode.title !== original.name &&
        !nextAltNames.includes(episode.title)
      ) {
        nextAltNames.push(episode.title);
      }
      const sonarrRuntime =
        episode.expectedRuntimeSeconds !== null && episode.expectedRuntimeSeconds > 0
          ? episode.expectedRuntimeSeconds / 60
          : null;
      const nextRuntime = sonarrRuntime ?? original.runtime;
      const nextAbsolute = original.absoluteNumber ?? episode.absoluteEpisodeNumber ?? null;
      if (
        nextAltNames.length !== (original.alternateNames?.length ?? 0) ||
        nextRuntime !== original.runtime ||
        (nextAbsolute !== null && nextAbsolute !== (original.absoluteNumber ?? null))
      ) {
        episodes[originalIdx] = {
          ...original,
          ...(nextAltNames.length > 0 ? { alternateNames: nextAltNames } : {}),
          ...(nextAbsolute !== null ? { absoluteNumber: nextAbsolute } : {}),
          runtime: nextRuntime,
        };
      }
      continue;
    }
    episodes.push({
      name: episode.title,
      aired: episode.aired,
      runtime: episode.expectedRuntimeSeconds === null ? null : episode.expectedRuntimeSeconds / 60,
      seasonNumber: episode.seasonNumber,
      episodeNumber: episode.episodeNumber,
      ...(episode.absoluteEpisodeNumber ? { absoluteNumber: episode.absoluteEpisodeNumber } : {}),
      metadataSource: "sonarr",
    });
  }
  return {
    ...(base ?? {
      id: supplemental.series.tvdbId,
      name: supplemental.series.title,
      germanName: null,
      aliases: [],
    }),
    aliases: [
      ...(base?.aliases ?? []),
      ...(supplemental.series.aliases ?? [])
        .filter((name) => !base?.aliases.some((alias) => alias.name === name))
        .map((name) => ({ name, language: "und" })),
    ],
    episodes,
    // Sonarr does not use arbitrary TVDB translations as import aliases. Keep a
    // localized release name only when this same instance recognizes it globally.
    sonarrReleaseName:
      base?.germanName &&
      [supplemental.series.title, ...(supplemental.series.aliases ?? [])].some(
        (name) =>
          name.normalize("NFC").trim().toLocaleLowerCase("de-DE") ===
          base.germanName!.normalize("NFC").trim().toLocaleLowerCase("de-DE")
      )
        ? base.germanName
        : supplemental.series.title,
    sonarrVerifiedCoordinates: supplemental.episodes.map(coordinate),
    sonarrMonitoredCoordinates: supplemental.series.monitored
      ? supplemental.episodes
          .filter((episode) => episode.monitored && !episode.hasFile)
          .map(coordinate)
      : [],
    sonarrBlockedCoordinates: [...blocked],
    ...(supplemental.series.seriesType ? { seriesType: supplemental.series.seriesType } : {}),
    ...(supplemental.series.imdbId !== undefined ? { imdbId: supplemental.series.imdbId } : {}),
    ...(supplemental.series.tmdbId !== undefined ? { tmdbId: supplemental.series.tmdbId } : {}),
    ...(supplemental.series.tvMazeId !== undefined
      ? { tvMazeId: supplemental.series.tvMazeId }
      : {}),
    ...(supplemental.series.tvRageId !== undefined
      ? { tvRageId: supplemental.series.tvRageId }
      : {}),
  };
}
