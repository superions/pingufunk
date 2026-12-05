import { prisma } from "@/lib/db";
import { writesEnabled } from "@/lib/write-gate";
import { getMetadataTTL } from "@/lib/cache";
import { logger } from "@/lib/logger";
import type { HttpRequestBudget } from "@/lib/fetch-retry";
import { getMovieInfoByImdbId, getMovieInfoByTmdbId } from "@/metadata/tmdb";
import { getLiveArrMetadataFallback, readArrMovieSnapshotForMetadata } from "./arr-bridge";
import type { TmdbMovieData } from "@/types";
import type { ArrMetadataSource, MovieLookupInput } from "./types";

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
  } catch {
    return null;
  }
}

export async function persistTmdbMovie(movie: TmdbMovieData): Promise<void> {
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

async function defaultGetArrMovie(
  tmdbId: number | null,
  imdbId: string | null,
  budget?: HttpRequestBudget
): Promise<TmdbMovieData | null> {
  // Prefer persistent read-only ArrInventory snapshot before live Radarr API calls.
  const snapshot = await readArrMovieSnapshotForMetadata(tmdbId, imdbId);
  if (snapshot) return snapshot;
  // Once a persistent Radarr snapshot is populated, a miss means the movie is not
  // in Radarr — fall through to TmdbMovie cache / TMDB without live Arr roundtrips.
  try {
    if ((await prisma.arrMovie.count()) > 0) return null;
  } catch {
    /* Fall back to live Radarr when DB table is unavailable in isolated unit tests. */
  }
  if (!budget) return null;
  const live = getLiveArrMetadataFallback();
  return live ? live.getLiveMovie(tmdbId, imdbId, budget) : null;
}

/**
 * Source-agnostic movie resolution shared by ARD, ARTE, ZDF, SRF and YouTube.
 * Precedence: ArrInventory snapshot / Radarr -> persistent TmdbMovie DB cache -> TMDB API.
 */
export async function resolveMovie(
  input: MovieLookupInput,
  budget?: HttpRequestBudget,
  arrSource?: Pick<ArrMetadataSource, "getMovie">
): Promise<TmdbMovieData | null> {
  const tmdbId = input.tmdbId ?? null;
  const imdbId = input.imdbId ?? null;
  if (tmdbId === null && !imdbId) return null;

  const fromArr = arrSource
    ? await arrSource.getMovie(tmdbId, imdbId, budget)
    : await defaultGetArrMovie(tmdbId, imdbId, budget);
  if (fromArr) return fromArr;

  const persisted = await readPersistentTmdbMovie(tmdbId, imdbId);
  if (persisted) return persisted;

  let fetched: TmdbMovieData | null = null;
  if (tmdbId !== null) fetched = await getMovieInfoByTmdbId(tmdbId, budget);
  if (!fetched && imdbId) fetched = await getMovieInfoByImdbId(imdbId, budget);
  if (fetched) await persistTmdbMovie(fetched);
  return fetched;
}
