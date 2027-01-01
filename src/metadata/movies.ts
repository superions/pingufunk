import { prisma } from "@/lib/db";
import { createSubBudget, HttpRequestBudget } from "@/lib/fetch-retry";
import { writesEnabled } from "@/lib/write-gate";
import { getMetadataTTL } from "@/lib/cache";
import { describeError, logger } from "@/lib/logger";
import { parseAliases } from "@/lib/title-search-terms";
import type { RequestBudgetLike } from "@/types/budget";
import { getMovieInfoByImdbId, getMovieInfoByTmdbId } from "@/metadata/tmdb";
import { getTmdbApiKey } from "@/metadata/tmdb/client";
import { getLiveArrMetadataFallback, readArrMovieSnapshotForMetadata } from "./arr-bridge";
import type { TmdbMovieData } from "@/types";
import type { ArrMetadataSource, MovieLookupInput } from "./types";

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

async function hasArrMovieSnapshot(): Promise<boolean> {
  return (await prisma.arrMovie.count()) > 0;
}

const MOVIE_TMDB_ENRICH_RESERVE_MS = 4_000;
const MOVIE_TMDB_ENRICH_MAX_MS = 3_000;

function positiveRuntime(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function mergeMovieLocalization(base: TmdbMovieData, tmdb: TmdbMovieData): TmdbMovieData {
  const norm = (value: string | null | undefined) =>
    (value ?? "").trim().toLocaleLowerCase("de-DE");
  const baseSameTitle = norm(base.germanTitle) === norm(base.title);
  const tmdbHasDistinctGerman =
    Boolean(tmdb.germanTitle.trim()) && norm(tmdb.germanTitle) !== norm(base.germanTitle);

  // When Radarr stores an English/original title in both title & germanTitle, promote TMDB's
  // German title while keeping Radarr's original title in aliases so both languages still match.
  const germanTitle = baseSameTitle && tmdbHasDistinctGerman ? tmdb.germanTitle : base.germanTitle;
  const seen = new Set([norm(base.title), norm(germanTitle)].filter(Boolean));
  const aliases: string[] = [];
  for (const candidate of [
    ...(base.aliases ?? []),
    base.germanTitle,
    tmdb.germanTitle,
    tmdb.title,
    ...(tmdb.aliases ?? []),
  ]) {
    const trimmed = candidate?.trim();
    const key = norm(trimmed);
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    aliases.push(trimmed);
  }

  return {
    ...base,
    imdbId: base.imdbId ?? tmdb.imdbId,
    germanTitle,
    aliases,
    runtime: positiveRuntime(base.runtime) ?? positiveRuntime(tmdb.runtime),
    releaseDate: base.releaseDate ?? tmdb.releaseDate,
  };
}

/**
 * Best-effort localization enrichment for Radarr movies (which often carry English titles):
 * checks persistent TmdbMovie first (0 HTTP), then optional TMDB API behind a parent-debiting
 * sub-budget so a TMDB outage or hang can never drain the caller's primary search budget.
 * Signals `localizationIncomplete` when TMDB was configured but could not complete cleanly so
 * callers avoid poisoning the persistent `TmdbMovie` DB cache with unlocalized English rows.
 */
async function supplementArrMovieLocalization(
  arrMovie: TmdbMovieData,
  budget?: RequestBudgetLike,
  persistFetched = true
): Promise<{ movie: TmdbMovieData; localizationIncomplete: boolean }> {
  if (!Number.isSafeInteger(arrMovie.tmdbId) || arrMovie.tmdbId <= 0) {
    return { movie: arrMovie, localizationIncomplete: false };
  }
  const cached = await readPersistentTmdbMovie(arrMovie.tmdbId, arrMovie.imdbId);
  if (cached)
    return { movie: mergeMovieLocalization(arrMovie, cached), localizationIncomplete: false };

  if (!(await getTmdbApiKey())) return { movie: arrMovie, localizationIncomplete: false };
  let subBudget: RequestBudgetLike;
  if (budget) {
    const remainingMs = budget.deadlineAt - Date.now();
    if (remainingMs <= MOVIE_TMDB_ENRICH_RESERVE_MS || budget.remainingAttempts < 4) {
      return { movie: arrMovie, localizationIncomplete: true };
    }
    subBudget = createSubBudget(
      budget,
      3,
      Math.min(MOVIE_TMDB_ENRICH_MAX_MS, remainingMs - MOVIE_TMDB_ENRICH_RESERVE_MS)
    );
  } else {
    subBudget = new HttpRequestBudget(3, MOVIE_TMDB_ENRICH_MAX_MS);
  }

  try {
    const fetched = await getMovieInfoByTmdbId(arrMovie.tmdbId, subBudget);
    if (fetched) {
      if (persistFetched) await persistTmdbMovie(fetched);
      return { movie: mergeMovieLocalization(arrMovie, fetched), localizationIncomplete: false };
    }
    return { movie: arrMovie, localizationIncomplete: false };
  } catch {
    /* Optional TMDB supplementation must never break Radarr snapshot continuity. */
    return { movie: arrMovie, localizationIncomplete: true };
  }
}

/**
 * Source-agnostic movie resolution shared by ARD, ARTE, ZDF, SRF and YouTube.
 * Precedence: ArrInventory snapshot -> persistent TmdbMovie DB cache -> live Radarr fallback -> TMDB API.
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
    if (fromArr) return fromArr;
  } else {
    // Prefer persistent read-only ArrInventory snapshot before live Radarr API calls.
    const snapshot = await readArrMovieSnapshotForMetadata(tmdbId, imdbId);
    if (snapshot) return (await supplementArrMovieLocalization(snapshot, budget)).movie;
  }

  const persisted = await readPersistentTmdbMovie(tmdbId, imdbId);
  if (persisted) return persisted;

  // Snapshot misses happen immediately on Radarr "Add + Search" before the next periodic sync.
  // Query live Radarr via the Pillar-2 bridge and cache hits in TmdbMovie for offline continuity
  // only when optional TMDB localization did not fail transiently.
  if (!arrSource && budget) {
    const live = getLiveArrMetadataFallback();
    if (live) {
      try {
        const fromLiveArr = await live.getLiveMovie(tmdbId, imdbId, budget);
        if (fromLiveArr) {
          const { movie: enriched, localizationIncomplete } = await supplementArrMovieLocalization(
            fromLiveArr,
            budget,
            false
          );
          if (!localizationIncomplete) {
            await persistTmdbMovie(enriched);
          }
          return enriched;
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
