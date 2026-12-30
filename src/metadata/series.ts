import { LRUCache } from "lru-cache";
import { prisma, writeTransaction } from "@/lib/db";
import { writesEnabled } from "@/lib/write-gate";
import { getMetadataTTL, metadataCacheKey } from "@/lib/cache";
import { getCredentialSetting } from "@/lib/settings";
import { ProviderResponseError } from "@/lib/bounded-provider-json";
import type { RequestBudgetLike } from "@/types/budget";
import { describeError, logger } from "@/lib/logger";
import {
  findTvdbIdByRemoteId as findTvdbIdViaTvdbRemoteId,
  getShowInfoByTvdbId as getTvdbShow,
} from "@/metadata/tvdb";
import {
  findTvdbIdByExternalId as findTvdbIdViaTmdb,
  getShowInfoByTvdbId as getTmdbShow,
} from "@/metadata/tmdb";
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
    const isLocalizedGerman = row.slug === "tmdb:de" || row.slug === "tvdb:de";
    return {
      id: row.id,
      name: row.name,
      germanName: row.germanName,
      aliases,
      ...(isLocalizedGerman ? { episodeNameLanguage: "de" as const } : {}),
      episodes: row.episodes.map((ep) => ({
        name: ep.name ?? "",
        ...(isLocalizedGerman && ep.name ? { nameLanguage: "de" as const } : {}),
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        ...(ep.absoluteNumber !== null ? { absoluteNumber: ep.absoluteNumber } : {}),
        aired: ep.aired,
        runtime: ep.runtime,
      })),
    };
  } catch (error) {
    logger.warn("Metadata", "Failed to read persistent TvdbSeries cache", describeError(error));
    return null;
  }
}

async function persistTvdbSeries(data: TvdbData): Promise<void> {
  if (!writesEnabled()) return;
  const ttlSeconds = Math.max(60, getMetadataTTL());
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  const languageSlug = data.episodeNameLanguage === "de" ? "tmdb:de" : null;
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
              absoluteNumber: ep.absoluteNumber ?? null,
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

function normalizeComparisonTitle(value: string | null | undefined): string {
  return (value ?? "").normalize("NFC").trim().toLocaleLowerCase("de-DE");
}

/**
 * Supplement an English-only or partially localized TVDB series with German titles, DACH aliases,
 * and German episode titles from TMDB `de-DE` while preserving TVDB coordinates & `absoluteNumber`.
 */
function mergeTmdbGermanSupplement(tvdb: TvdbData, tmdb: TvdbData): TvdbData {
  const tvdbNameNorm = normalizeComparisonTitle(tvdb.name);
  const tvdbGermanNorm = normalizeComparisonTitle(tvdb.germanName);
  const tmdbGermanNorm = normalizeComparisonTitle(tmdb.germanName);
  const germanName =
    !tvdbGermanNorm ||
    (tvdbGermanNorm === tvdbNameNorm && Boolean(tmdbGermanNorm) && tmdbGermanNorm !== tvdbNameNorm)
      ? (tmdb.germanName ?? tvdb.germanName)
      : tvdb.germanName;

  const seenAliases = new Set(
    [tvdb.name, germanName].filter((v): v is string => Boolean(v)).map(normalizeComparisonTitle)
  );
  const aliases: TvdbAlias[] = [];
  for (const entry of [...tvdb.aliases, ...tmdb.aliases]) {
    const trimmed = entry.name.trim();
    const key = normalizeComparisonTitle(trimmed);
    if (!trimmed || seenAliases.has(key)) continue;
    seenAliases.add(key);
    aliases.push({ language: entry.language || "deu", name: trimmed });
  }

  if (tvdb.episodes.length === 0 && tmdb.episodes.length > 0) {
    return {
      ...tvdb,
      germanName,
      aliases,
      ...(tmdb.episodeNameLanguage ? { episodeNameLanguage: tmdb.episodeNameLanguage } : {}),
      episodes: tmdb.episodes,
    };
  }

  const tmdbEpisodeByCoord = new Map(
    tmdb.episodes.map((ep) => [`${ep.seasonNumber}:${ep.episodeNumber}`, ep])
  );
  let hasGermanEpisodeNames = tvdb.episodeNameLanguage === "de";
  const episodes = tvdb.episodes.map((ep) => {
    const tmdbEp = tmdbEpisodeByCoord.get(`${ep.seasonNumber}:${ep.episodeNumber}`);
    if (!tmdbEp) return ep;
    const tmdbName = tmdbEp.name.trim();
    const shouldUseTmdbName = ep.nameLanguage !== "de" && Boolean(tmdbName);
    if (shouldUseTmdbName) {
      hasGermanEpisodeNames = true;
      const alternateNames = [...(ep.alternateNames ?? [])];
      if (
        ep.name.trim() &&
        normalizeComparisonTitle(ep.name) !== normalizeComparisonTitle(tmdbName) &&
        !alternateNames.includes(ep.name)
      ) {
        alternateNames.push(ep.name);
      }
      return {
        ...ep,
        name: tmdbName,
        nameLanguage: "de" as const,
        ...(alternateNames.length > 0 ? { alternateNames } : {}),
        aired: ep.aired ?? tmdbEp.aired,
        runtime: ep.runtime ?? tmdbEp.runtime,
      };
    }
    return {
      ...ep,
      aired: ep.aired ?? tmdbEp.aired,
      runtime: ep.runtime ?? tmdbEp.runtime,
    };
  });

  return {
    ...tvdb,
    germanName,
    aliases,
    ...(hasGermanEpisodeNames ? { episodeNameLanguage: "de" as const } : {}),
    episodes,
  };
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
  if (persisted) return supplementLocalShow(localShow, persisted);

  let providerUnavailable = false;
  const tvdbApiKey = await getCredentialSetting("api.tvdb.key");
  const tmdbApiKey = await getCredentialSetting("api.tmdb.key");
  if (tvdbApiKey) {
    try {
      const tvdbResult = await getTvdbShow(tvdbId, budget);
      if (tvdbResult) {
        let resolvedTvdb = tvdbResult;
        const needsGermanSupplement =
          !tvdbResult.germanName?.trim() || tvdbResult.episodeNameLanguage !== "de";
        if (needsGermanSupplement && tmdbApiKey?.startsWith("eyJ")) {
          try {
            const tmdbSupplement = await getTmdbShow(tvdbId, budget, knownTmdbId);
            if (tmdbSupplement) {
              resolvedTvdb = mergeTmdbGermanSupplement(tvdbResult, tmdbSupplement);
            }
          } catch (error) {
            logger.warn(
              "Metadata",
              "TMDB German supplement failed; preserving TVDB base metadata",
              describeError(error)
            );
          }
        }
        await persistTvdbSeries(resolvedTvdb);
        return supplementLocalShow(localShow, resolvedTvdb);
      }
    } catch {
      budget?.assertAvailable();
      providerUnavailable = true;
    }
  }

  if (tmdbApiKey?.startsWith("eyJ")) {
    try {
      const tmdbResult = await getTmdbShow(tvdbId, budget, knownTmdbId);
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
  if (live) {
    try {
      const liveTvdbId = await live.findLiveSeriesTvdbId(input, budget);
      if (liveTvdbId !== null) return liveTvdbId;
    } catch (error) {
      if (await hasArrSeriesSnapshot()) {
        logger.warn("Metadata", "Live Sonarr external-ID fallback failed after snapshot miss");
      } else {
        // Still attempt TMDB/TVDB lookup before failing when metadata keys exist.
        const hasMetadataKeys = Boolean(
          (await getCredentialSetting("api.tmdb.key"))?.startsWith("eyJ") ||
          (await getCredentialSetting("api.tvdb.key"))
        );
        if (!hasMetadataKeys) throw error;
      }
    }
  }

  // Resolve external IDs via TMDB v3 and TVDB v4 even when Sonarr is unconfigured or absent.
  const tmdbKey = await getCredentialSetting("api.tmdb.key");
  if (tmdbKey?.startsWith("eyJ") && (input.tmdbId || input.imdbId || input.tvRageId)) {
    const tmdbResolved = await findTvdbIdViaTmdb(
      { imdbId: input.imdbId, tmdbId: input.tmdbId, tvRageId: input.tvRageId },
      budget
    );
    if (tmdbResolved !== null) return tmdbResolved;
  }

  const tvdbKey = await getCredentialSetting("api.tvdb.key");
  if (tvdbKey) {
    const candidates = [
      input.imdbId?.trim(),
      input.tmdbId ? String(input.tmdbId) : null,
      input.tvMazeId ? String(input.tvMazeId) : null,
      input.tvRageId ? String(input.tvRageId) : null,
    ].filter((val): val is string => Boolean(val));
    for (const remoteId of candidates) {
      const tvdbResolved = await findTvdbIdViaTvdbRemoteId(remoteId, budget);
      if (tvdbResolved !== null) return tvdbResolved;
    }
  }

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
  if (base) {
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
