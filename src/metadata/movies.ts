import { prisma } from "@/lib/db";
import { writesEnabled } from "@/lib/write-gate";
import { getMetadataTTL } from "@/lib/cache";
import { describeError, logger } from "@/lib/logger";
import { parseAliases } from "@/lib/title-search-terms";
import type { RequestBudgetLike } from "@/types/budget";
import { getMovieInfoByImdbId, getMovieInfoByTmdbId, getTmdbApiKey } from "@/metadata/tmdb";
import { getLiveArrMetadataFallback, readArrMovieSnapshotForMetadata } from "./arr-bridge";
import type { TmdbMovieData } from "@/types";
import type { ArrMetadataSource, MovieLookupInput } from "./types";

function normalizeComparisonTitle(value: string | null | undefined): string {
  return (value ?? "").normalize("NFC").trim().toLocaleLowerCase("de-DE");
}

function mergeMovieWithTmdbGerman(arrMovie: TmdbMovieData, tmdb: TmdbMovieData): TmdbMovieData {
  const nextGermanTitle = tmdb.germanTitle.trim() || arrMovie.germanTitle;
  const seenAliases = new Set(
    [arrMovie.title, nextGermanTitle]
      .filter((title): title is string => Boolean(title?.trim()))
      .map(normalizeComparisonTitle)
  );
  const aliases: string[] = [];
  const candidateAliases = [
    ...(arrMovie.aliases ?? []),
    ...(tmdb.aliases ?? []),
    ...(arrMovie.germanTitle.trim() ? [arrMovie.germanTitle] : []),
  ];
  for (const candidate of candidateAliases) {
    const trimmed = candidate.trim();
    const key = normalizeComparisonTitle(trimmed);
    if (!trimmed || seenAliases.has(key)) continue;
    seenAliases.add(key);
    aliases.push(trimmed);
  }
  return {
    ...arrMovie,
    imdbId: arrMovie.imdbId ?? tmdb.imdbId,
    germanTitle: nextGermanTitle,
    aliases,
    runtime: arrMovie.runtime ?? tmdb.runtime,
    productionYear: arrMovie.productionYear ?? tmdb.productionYear,
    releaseDate: arrMovie.releaseDate ?? tmdb.releaseDate,
  };
}

async function readPersistentTmdbMovie(
  tmdbId: number | null,
  imdbId: string | null
): Promise<TmdbMovieData | null> {
  try {
    const row =
      tmdbId !== null && Number.isSafeInteger(tmdbId) && tmdbId > 0
        ? await prisma.tmdbMovie.findUnique({ where: { tmdbId } })
        : imdbId
          ? await prisma.tmdbMovie.findFirst({ where: { imdbId } })
          : null;
    if (!row || row.expiresAt.getTime() <= Date.now()) return null;
    return {
      tmdbId: row.tmdbId,
      imdbId: row.imdbId,
      title: row.title,
      germanTitle: row.germanTitle,
      aliases: parseAliases(row.aliasesJson),
      productionYear: row.productionYear,
      runtime: row.runtimeMinutes,
      releaseDate: row.productionYear ? `${row.productionYear}-01-01` : null,
    };
  } catch (error) {
    logger.warn("Metadata", "Failed to read persistent TmdbMovie cache", describeError(error));
    return null;
  }
}

async function persistTmdbMovie(movie: TmdbMovieData): Promise<void> {
  if (!writesEnabled() || !Number.isSafeInteger(movie.tmdbId) || movie.tmdbId <= 0) return;
  const ttlSeconds = Math.max(60, getMetadataTTL());
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  const year =
    movie.productionYear ??
    (movie.releaseDate && /^\d{4}/.test(movie.releaseDate)
      ? Number(movie.releaseDate.slice(0, 4))
      : null);
  try {
    await prisma.tmdbMovie.upsert({
      where: { tmdbId: movie.tmdbId },
      create: {
        tmdbId: movie.tmdbId,
        imdbId: movie.imdbId ?? null,
        title: movie.title,
        germanTitle: movie.germanTitle,
        aliasesJson: JSON.stringify(movie.aliases ?? []),
        productionYear: year,
        runtimeMinutes: movie.runtime ?? null,
        cachedAt: now,
        expiresAt,
      },
      update: {
        imdbId: movie.imdbId ?? null,
        title: movie.title,
        germanTitle: movie.germanTitle,
        aliasesJson: JSON.stringify(movie.aliases ?? []),
        productionYear: year,
        runtimeMinutes: movie.runtime ?? null,
        cachedAt: now,
        expiresAt,
      },
    });
  } catch {
    logger.warn("Metadata", "Failed to persist TmdbMovie cache row", { tmdbId: movie.tmdbId });
  }
}

async function supplementArrMovieGermanTitle(
  arrMovie: TmdbMovieData,
  budget?: RequestBudgetLike
): Promise<TmdbMovieData> {
  const germanNorm = normalizeComparisonTitle(arrMovie.germanTitle);
  const titleNorm = normalizeComparisonTitle(arrMovie.title);
  const needsGermanSupplement = !germanNorm || germanNorm === titleNorm;
  if (!needsGermanSupplement) return arrMovie;

  const cached = await readPersistentTmdbMovie(arrMovie.tmdbId, arrMovie.imdbId);
  if (cached) return mergeMovieWithTmdbGerman(arrMovie, cached);

  const apiKey = await getTmdbApiKey();
  if (!apiKey) return arrMovie;

  try {
    let fetched: TmdbMovieData | null = null;
    if (Number.isSafeInteger(arrMovie.tmdbId) && arrMovie.tmdbId > 0) {
      fetched = await getMovieInfoByTmdbId(arrMovie.tmdbId, budget);
    }
    if (!fetched && arrMovie.imdbId) {
      fetched = await getMovieInfoByImdbId(arrMovie.imdbId, budget);
    }
    if (!fetched) return arrMovie;
    await persistTmdbMovie(fetched);
    return mergeMovieWithTmdbGerman(arrMovie, fetched);
  } catch (error) {
    logger.warn(
      "Metadata",
      "TMDB German supplement for ArrMovie failed; keeping Arr metadata",
      describeError(error)
    );
    return arrMovie;
  }
}

async function hasArrMovieSnapshot(): Promise<boolean> {
  return (await prisma.arrMovie.count()) > 0;
}

/**
 * Source-agnostic movie resolution shared by ARD, ARTE, ZDF, SRF and YouTube.
 * Precedence: ArrInventory snapshot (supplemented with TMDB de-DE when English-only) ->
 * persistent TmdbMovie DB cache -> live Radarr fallback -> TMDB API.
 */
export async function resolveMovie(
  input: MovieLookupInput,
  budget?: RequestBudgetLike,
  arrSource?: Pick<ArrMetadataSource, "getMovie">
): Promise<TmdbMovieData | null> {
  const tmdbId = input.tmdbId ?? null;
  const imdbId = input.imdbId ?? null;
  if (tmdbId === null && !imdbId) return null;

  if (arrSource) {
    const fromArr = await arrSource.getMovie(tmdbId, imdbId, budget);
    if (fromArr) return supplementArrMovieGermanTitle(fromArr, budget);
  } else {
    // Prefer persistent read-only ArrInventory snapshot before live Radarr API calls.
    const snapshot = await readArrMovieSnapshotForMetadata(tmdbId, imdbId);
    if (snapshot) return supplementArrMovieGermanTitle(snapshot, budget);
  }

  const persisted = await readPersistentTmdbMovie(tmdbId, imdbId);
  if (persisted) return persisted;

  // Snapshot misses happen immediately on Radarr "Add + Search" before the next periodic sync.
  // Query live Radarr via the Pillar-2 bridge and cache hits in TmdbMovie for offline continuity.
  if (!arrSource && budget) {
    const live = getLiveArrMetadataFallback();
    if (live) {
      try {
        const fromLiveArr = await live.getLiveMovie(tmdbId, imdbId, budget);
        if (fromLiveArr) {
          const localized = await supplementArrMovieGermanTitle(fromLiveArr, budget);
          await persistTmdbMovie(localized);
          return localized;
        }
      } catch (error) {
        // On cold start (no persistent ArrMovie snapshot yet), fail closed immediately so
        // an enabled Radarr outage is never camouflaged or bypassed via TMDB.
        if (!(await hasArrMovieSnapshot())) throw error;
        logger.warn("Metadata", "Live Radarr fallback failed after snapshot miss", {
          tmdbId,
          imdbId,
        });
      }
    }
  }

  let fetched: TmdbMovieData | null = null;
  if (tmdbId !== null) fetched = await getMovieInfoByTmdbId(tmdbId, budget);
  if (!fetched && imdbId) fetched = await getMovieInfoByImdbId(imdbId, budget);
  if (fetched) {
    await persistTmdbMovie(fetched);
    return fetched;
  }

  return null;
}
