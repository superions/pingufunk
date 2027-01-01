import { LRUCache } from "lru-cache";
import { z } from "zod";
import { prisma, writeTransaction } from "@/lib/db";
import { writesEnabled } from "@/lib/write-gate";
import { cacheMetadataMiss, getMetadataTTL, hasMetadataMiss, metadataCacheKey } from "@/lib/cache";
import { createProcessSingleton } from "@/lib/process-singleton";
import { FetchBudgetError, fetchWithRetry } from "@/lib/fetch-retry";
import { getCredentialSetting } from "@/lib/settings";
import { ProviderResponseError, readBoundedProviderJson } from "@/lib/bounded-provider-json";
import type { RequestBudgetLike } from "@/types/budget";
import { describeError, logger } from "@/lib/logger";
import { getShowInfoByTvdbId as getTvdbShow, resolveTvdbIdByRemoteId } from "@/metadata/tvdb";
import {
  getShowInfoByTvdbId as getTmdbShow,
  resolveTvdbIdByExternalId as resolveTmdbExternalTvdbId,
} from "@/metadata/tmdb";
import {
  isIncompleteSeriesMetadata,
  markIncompleteSeriesMetadata,
} from "@/metadata/partial-marker";
import { mergeSonarrShow, SonarrUnavailableError, type SonarrShow } from "./sonarr-metadata";
import {
  findArrSeriesTvdbIdByExternalId,
  getLiveArrMetadataFallback,
  readArrSeriesSnapshotForMetadata,
} from "./arr-bridge";
import type { TvdbAlias, TvdbData } from "@/types";
import {
  getLocalShow,
  loadLocalShows,
  readBundledLocalShow,
  supplementLocalShow,
} from "./shows-catalogue";
import type { ArrMetadataSource, SeriesLookupInput } from "./types";

const baseShows = new LRUCache<string, TvdbData>({ max: 256, ttl: 600_000 });
// Short-lived miss cache prevents repeated per-series Prisma lookups on every RSS poll for
// ArrSeries rows that intentionally have no TvdbSeries or bundled shows.json entry.
const baseShowMisses = new LRUCache<string, true>({ max: 512, ttl: 60_000 });

export async function readPersistentTvdbSeries(tvdbId: number): Promise<TvdbData | null> {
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
    const isLocalizedGerman = row.slug === "tmdb:de";
    const partialGermanCoords =
      !isLocalizedGerman && row.slug?.startsWith("partial:de:")
        ? new Set(
            row.slug
              .slice("partial:de:".length)
              .split(",")
              .filter((entry) => /^\d+:\d+$/.test(entry))
          )
        : null;
    return {
      id: row.id,
      name: row.name,
      germanName: row.germanName,
      aliases,
      ...(isLocalizedGerman ? { episodeNameLanguage: "de" as const } : {}),
      episodes: row.episodes.map((ep) => {
        const epLocalizedGerman =
          isLocalizedGerman ||
          Boolean(partialGermanCoords?.has(`${ep.seasonNumber}:${ep.episodeNumber}`));
        return {
          name: ep.name ?? "",
          ...(epLocalizedGerman ? { nameLanguage: "de" as const } : {}),
          seasonNumber: ep.seasonNumber,
          episodeNumber: ep.episodeNumber,
          aired: ep.aired,
          runtime: ep.runtime,
        };
      }),
    };
  } catch (error) {
    logger.warn("Metadata", "Failed to read persistent TvdbSeries cache", describeError(error));
    return null;
  }
}

async function persistTvdbSeries(data: TvdbData): Promise<void> {
  if (!writesEnabled() || isIncompleteSeriesMetadata(data)) return;
  const ttlSeconds = Math.max(60, getMetadataTTL());
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  // Only stamp whole-series `"tmdb:de"` when the series itself is predominantly German.
  // For partially German series, record only the exact German episode coordinates so English
  // episodes retain Sonarr's title-mismatch protection after DB cache reload.
  let languageSlug: string | null = null;
  if (data.episodeNameLanguage === "de") {
    languageSlug = "tmdb:de";
  } else {
    const germanCoords: string[] = [];
    let totalLen = "partial:de:".length;
    for (const ep of data.episodes) {
      if (ep.nameLanguage !== "de") continue;
      const coord = `${ep.seasonNumber}:${ep.episodeNumber}`;
      const addedLen = coord.length + (germanCoords.length > 0 ? 1 : 0);
      if (totalLen + addedLen > 4096) break;
      germanCoords.push(coord);
      totalLen += addedLen;
    }
    if (germanCoords.length > 0) {
      languageSlug = `partial:de:${germanCoords.join(",")}`;
    }
  }
  try {
    await writeTransaction(
      async (tx) => {
        await tx.tvdbSeries.upsert({
          where: { id: data.id },
          create: {
            id: data.id,
            name: data.name,
            germanName: data.germanName,
            slug: languageSlug,
            aliases: JSON.stringify(data.aliases ?? []),
            cachedAt: now,
            expiresAt,
          },
          update: {
            name: data.name,
            germanName: data.germanName,
            slug: languageSlug,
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

function toUtcIsoDay(date: Date | null | undefined): string | null {
  return date && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

/**
 * Merge TMDB German episodes & DACH aliases into a TVDB series when TVDB lacks predominant
 * German episode localization so configuring both providers never degrades German matching.
 * Never overlays TMDB titles across conflicting UTC air days (TVDB/TMDB season-split safety)
 * and preserves already-verified TVDB German episode titles.
 */
function mergeTvdbAndTmdbShow(tvdb: TvdbData, tmdb: TvdbData): TvdbData {
  const germanName =
    tvdb.germanName &&
    tvdb.germanName.trim().toLocaleLowerCase("de-DE") !==
      tvdb.name.trim().toLocaleLowerCase("de-DE")
      ? tvdb.germanName
      : tmdb.germanName || tvdb.germanName;

  const seenAliases = new Set(
    [tvdb.name, germanName].filter(Boolean).map((v) => v!.trim().toLocaleLowerCase("de-DE"))
  );
  const aliases: TvdbAlias[] = [];
  for (const alias of [...tvdb.aliases, ...tmdb.aliases]) {
    const trimmed = alias.name.trim();
    const key = trimmed.toLocaleLowerCase("de-DE");
    if (!trimmed || seenAliases.has(key)) continue;
    seenAliases.add(key);
    aliases.push({ name: trimmed, language: alias.language });
  }

  const episodesByCoord = new Map(
    tvdb.episodes.map((ep) => [`${ep.seasonNumber}:${ep.episodeNumber}`, ep])
  );
  for (const tmdbEp of tmdb.episodes) {
    const coord = `${tmdbEp.seasonNumber}:${tmdbEp.episodeNumber}`;
    const existing = episodesByCoord.get(coord);
    const tmdbName = tmdbEp.name.trim();
    if (existing && tmdbName) {
      const existingDay = toUtcIsoDay(existing.aired);
      const tmdbDay = toUtcIsoDay(tmdbEp.aired);
      // Fail closed when TVDB and TMDB disagree on the episode's air date (different season split).
      if (existingDay && tmdbDay && existingDay !== tmdbDay) {
        continue;
      }
      // Preserve an already-verified German TVDB episode title rather than overwriting it.
      if (existing.nameLanguage === "de" && existing.name.trim()) {
        const alternateNames =
          existing.name.trim().toLocaleLowerCase("de-DE") !== tmdbName.toLocaleLowerCase("de-DE")
            ? [...new Set([...(existing.alternateNames ?? []), tmdbName])]
            : existing.alternateNames;
        episodesByCoord.set(coord, {
          ...existing,
          ...(alternateNames && alternateNames.length > 0 ? { alternateNames } : {}),
          aired: existing.aired ?? tmdbEp.aired,
          runtime: existing.runtime ?? tmdbEp.runtime,
        });
        continue;
      }
      const prevName = existing.name.trim();
      const alternateNames =
        prevName && prevName.toLocaleLowerCase("de-DE") !== tmdbName.toLocaleLowerCase("de-DE")
          ? [...new Set([...(existing.alternateNames ?? []), prevName])]
          : existing.alternateNames;
      episodesByCoord.set(coord, {
        ...existing,
        name: tmdbName,
        nameLanguage: tmdbEp.nameLanguage ?? "de",
        ...(alternateNames && alternateNames.length > 0 ? { alternateNames } : {}),
        aired: existing.aired ?? tmdbEp.aired,
        runtime: existing.runtime ?? tmdbEp.runtime,
      });
    } else if (!existing) {
      episodesByCoord.set(coord, tmdbEp);
    }
  }

  const episodes = [...episodesByCoord.values()].sort(
    (a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber
  );

  const merged: TvdbData = {
    ...tvdb,
    germanName,
    aliases,
    episodeNameLanguage: tmdb.episodeNameLanguage ?? tvdb.episodeNameLanguage,
    episodes,
  };
  if (isIncompleteSeriesMetadata(tvdb) || isIncompleteSeriesMetadata(tmdb)) {
    markIncompleteSeriesMetadata(merged);
  }
  return merged;
}

function supplementWithCompleteness(localShow: TvdbData | null, data: TvdbData): TvdbData {
  const supplemented = supplementLocalShow(localShow, data);
  return isIncompleteSeriesMetadata(data)
    ? markIncompleteSeriesMetadata(supplemented)
    : supplemented;
}

export async function getBaseSeriesMetadata(
  tvdbId: number,
  budget?: RequestBudgetLike,
  knownTmdbId?: number | null
): Promise<TvdbData | null> {
  if (!Number.isSafeInteger(tvdbId) || tvdbId < 1) return null;

  await loadLocalShows(budget);
  const localShow = getLocalShow(tvdbId);

  // Check persistent DB cache before calling external TVDB/TMDB APIs.
  const persisted = await readPersistentTvdbSeries(tvdbId);
  if (persisted) return supplementWithCompleteness(localShow, persisted);

  let providerUnavailable = false;
  const tvdbApiKey = await getCredentialSetting("api.tvdb.key");
  const tmdbApiKey = await getCredentialSetting("api.tmdb.key");
  const hasValidTmdb = Boolean(tmdbApiKey?.startsWith("eyJ"));

  let tvdbResult: TvdbData | null = null;
  if (tvdbApiKey) {
    try {
      tvdbResult = await getTvdbShow(tvdbId, budget);
    } catch {
      budget?.assertAvailable();
      providerUnavailable = true;
    }
  }

  // If TVDB succeeded with predominant German localization (or no TMDB key exists), return it;
  // otherwise allow TMDB to enrich missing German episode titles & DACH aliases.
  if (tvdbResult && (tvdbResult.episodeNameLanguage === "de" || !hasValidTmdb)) {
    await persistTvdbSeries(tvdbResult);
    return supplementWithCompleteness(localShow, tvdbResult);
  }

  let tmdbEnrichmentFailed = false;
  if (hasValidTmdb) {
    try {
      const tmdbResult = await getTmdbShow(tvdbId, budget, knownTmdbId);
      if (tmdbResult) {
        const merged = tvdbResult ? mergeTvdbAndTmdbShow(tvdbResult, tmdbResult) : tmdbResult;
        await persistTvdbSeries(merged);
        return supplementWithCompleteness(localShow, merged);
      }
    } catch {
      tmdbEnrichmentFailed = true;
      if (!tvdbResult) {
        budget?.assertAvailable();
        providerUnavailable = true;
      }
    }
  }

  if (tvdbResult) {
    // Do NOT persist un-localized TVDB fallback when optional TMDB enrichment failed transiently.
    // Clone before marking incomplete so we never taint `tvdbCache`'s live cached object reference.
    if (tmdbEnrichmentFailed) {
      return supplementWithCompleteness(localShow, markIncompleteSeriesMetadata({ ...tvdbResult }));
    }
    await persistTvdbSeries(tvdbResult);
    return supplementWithCompleteness(localShow, tvdbResult);
  }

  if (localShow) return localShow;
  if (providerUnavailable) throw new ProviderResponseError();
  return null;
}

async function hasArrSeriesSnapshot(): Promise<boolean> {
  return (await prisma.arrSeries.count()) > 0;
}

async function defaultGetArrSeries(
  tvdbId: number,
  budget?: RequestBudgetLike
): Promise<SonarrShow | null> {
  // Prefer persistent read-only ArrInventory snapshot so searches survive Sonarr restarts.
  const snapshot = await readArrSeriesSnapshotForMetadata(tvdbId);
  if (snapshot) return snapshot;

  // Snapshot misses happen immediately on Sonarr "Add + Search" before the next periodic sync.
  const live = getLiveArrMetadataFallback();
  if (!live) return null;
  try {
    return await live.getLiveSeries(tvdbId, budget);
  } catch (error) {
    // Keep offline continuity when a persistent snapshot exists; fail closed on cold start.
    if (await hasArrSeriesSnapshot()) {
      logger.warn("Metadata", "Live Sonarr fallback failed after snapshot miss", { tvdbId });
      return null;
    }
    throw error;
  }
}

const MAX_INT32_ID = 2_147_483_647;

const tvMazeTvdbCache = createProcessSingleton(
  "metadata.tvMazeTvdbCache",
  () => new LRUCache<string, number>({ max: 256, ttl: 600_000 })
);

const tvMazeShowSchema = z.object({
  externals: z
    .object({ thetvdb: z.number().int().positive().max(MAX_INT32_ID).nullable().optional() })
    .optional(),
});

async function resolveTvdbIdByTvMazeId(
  tvMazeId: number,
  budget?: RequestBudgetLike
): Promise<number | null> {
  if (!Number.isSafeInteger(tvMazeId) || tvMazeId < 1 || tvMazeId > MAX_INT32_ID) return null;
  // Only issue external TVMaze lookups when an external metadata provider (TMDB or TVDB) is
  // configured so offline/local-only installations never perform unexpected outbound egress.
  const [tvdbKey, tmdbKey] = await Promise.all([
    getCredentialSetting("api.tvdb.key"),
    getCredentialSetting("api.tmdb.key"),
  ]);
  if (!tvdbKey && !tmdbKey?.startsWith("eyJ")) return null;

  const cacheKey = metadataCacheKey("tvmaze-tvdb", tvMazeId, null);
  const cached = tvMazeTvdbCache.get(cacheKey);
  if (cached !== undefined) return cached;
  if (hasMetadataMiss(cacheKey)) return null;
  try {
    const response = await fetchWithRetry(
      `https://api.tvmaze.com/shows/${tvMazeId}`,
      { headers: { Accept: "application/json" }, redirect: "error" },
      { requestBudget: budget, maxRetries: 0 }
    );
    if (response.status === 404) {
      void response.body?.cancel().catch(() => {});
      cacheMetadataMiss(cacheKey);
      return null;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const parsed = tvMazeShowSchema.safeParse(
      await readBoundedProviderJson(response, budget?.deadlineAt ?? Date.now() + 10_000, 128 * 1024)
    );
    if (!parsed.success) return null;
    const tvdbId = parsed.data.externals?.thetvdb ?? null;
    if (tvdbId !== null) {
      tvMazeTvdbCache.set(cacheKey, tvdbId);
    } else {
      cacheMetadataMiss(cacheKey);
    }
    return tvdbId;
  } catch (error) {
    if (error instanceof FetchBudgetError) throw error;
    logger.warn("Metadata", "TVMaze external-ID lookup failed", describeError(error));
    return null;
  }
}

async function resolveTvdbIdFromExternalIds(
  input: SeriesLookupInput,
  budget?: RequestBudgetLike
): Promise<number | null> {
  if (input.tvdbId && Number.isSafeInteger(input.tvdbId) && input.tvdbId >= 1) {
    return input.tvdbId;
  }
  const hasExternal = Boolean(input.imdbId || input.tmdbId || input.tvMazeId || input.tvRageId);
  if (!hasExternal) return null;

  const snapshotTvdbId = await findArrSeriesTvdbIdByExternalId(input);
  if (snapshotTvdbId !== null) return snapshotTvdbId;

  const live = getLiveArrMetadataFallback();
  let liveError: unknown = null;
  if (live) {
    try {
      const fromLive = await live.findLiveSeriesTvdbId(input, budget);
      if (fromLive !== null) return fromLive;
    } catch (error) {
      if (await hasArrSeriesSnapshot()) {
        logger.warn("Metadata", "Live Sonarr external-ID fallback failed after snapshot miss");
      } else {
        liveError = error;
      }
    }
  }

  // Standalone Prowlarr fallback: resolve `tmdbid`, `imdbid`, or `tvmazeid` via configured
  // metadata providers even when Sonarr is disabled or does not contain the series.
  if (input.tmdbId || input.imdbId) {
    const fromTmdb = await resolveTmdbExternalTvdbId(
      { tmdbId: input.tmdbId, imdbId: input.imdbId },
      budget
    );
    if (fromTmdb !== null) return fromTmdb;
  }
  if (input.imdbId) {
    const fromTvdb = await resolveTvdbIdByRemoteId(input.imdbId, budget);
    if (fromTvdb !== null) return fromTvdb;
  }
  if (input.tvMazeId) {
    const fromTvMaze = await resolveTvdbIdByTvMazeId(input.tvMazeId, budget);
    if (fromTvMaze !== null) return fromTvMaze;
  }

  if (liveError) throw liveError;
  return null;
}

/**
 * Source-agnostic series resolution shared by ARD, ARTE, ZDF, SRF and YouTube.
 * Precedence: curated data/shows.json (mediathekProgrammes) + persistent TVDB/TMDB DB cache
 * + read-only ArrInventory snapshot (with live Sonarr fallback on snapshot miss).
 */
export async function resolveSeries(
  input: SeriesLookupInput,
  budget?: RequestBudgetLike,
  arrSource?: Pick<ArrMetadataSource, "getSeries">
): Promise<TvdbData | null> {
  const tvdbId = await resolveTvdbIdFromExternalIds(input, budget);
  if (tvdbId === null || !Number.isSafeInteger(tvdbId) || tvdbId < 1) return null;

  // Load ArrSeries first (deferring errors) so ArrSeries.tmdbId is available for direct TMDB
  // lookup without regressing `{ ...base, sonarrUnavailable: true }` degradation on cold start.
  let supplemental: SonarrShow | null = null;
  let arrFailed = false;
  try {
    supplemental = arrSource
      ? await arrSource.getSeries(tvdbId, budget)
      : await defaultGetArrSeries(tvdbId, budget);
  } catch {
    arrFailed = true;
  }

  const knownTmdbId = input.tmdbId ?? supplemental?.series.tmdbId ?? null;
  let base: TvdbData | null = null;
  let baseUnavailable = false;
  try {
    base = await getBaseSeriesMetadata(tvdbId, budget, knownTmdbId);
  } catch {
    budget?.assertAvailable();
    baseUnavailable = true;
  }
  if (base && !isIncompleteSeriesMetadata(base)) {
    const cacheKey = metadataCacheKey("sonarr-base", tvdbId, null);
    baseShowMisses.delete(cacheKey);
    baseShows.set(cacheKey, structuredClone(base));
  }

  if (arrFailed) {
    if (base) return { ...base, sonarrUnavailable: true };
    throw new SonarrUnavailableError();
  }
  if (baseUnavailable && !supplemental) throw new SonarrUnavailableError();
  try {
    return supplemental ? mergeSonarrShow(base, supplemental) : base;
  } catch {
    if (base) return { ...base, sonarrUnavailable: true };
    throw new SonarrUnavailableError();
  }
}

export async function getBaseSeriesForRss(tvdbId: number): Promise<TvdbData | null> {
  const cacheKey = metadataCacheKey("sonarr-base", tvdbId, null);
  const cached = baseShows.get(cacheKey);
  if (cached) return structuredClone(cached);
  if (baseShowMisses.has(cacheKey)) return null;
  const persisted = await readPersistentTvdbSeries(tvdbId);
  const local = await readBundledLocalShow(tvdbId);
  const resolved = persisted ? supplementLocalShow(local, persisted) : local;
  if (resolved) {
    baseShows.set(cacheKey, structuredClone(resolved));
    return resolved;
  }
  baseShowMisses.set(cacheKey, true);
  return null;
}
