import { LRUCache } from "lru-cache";
import { prisma } from "@/lib/db";
import { createHash } from "node:crypto";
import { getDatabaseCacheScope } from "./database-identity";
import { describeError, logger } from "./logger";
import { createProcessSingleton } from "./process-singleton";
import { productSettingsContext } from "./product-settings-context";
import { SETTING_DEFINITIONS } from "./settings-schema";
import { writesEnabled } from "./write-gate";
import type { TvdbData, TmdbMovieData } from "@/types";

// Default TTL values (in seconds)
const DEFAULT_METADATA_TTL = Number(SETTING_DEFINITIONS["cache.ttl.metadata"].defaultValue);
const MAX_METADATA_TTL = SETTING_DEFINITIONS["cache.ttl.metadata"].max!;
const TTL_CACHE_DURATION = 60 * 1000; // 1 minute
const MAX_METADATA_IN_FLIGHT = 128;
const DATABASE_CACHE_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

function boundedTTL(value: string | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? Math.min(parsed, maximum) : fallback;
}

// Cache with custom TTL stored per entry
interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

class DynamicTTLCache<T> {
  private cache: LRUCache<string, CacheEntry<T>>;
  private getTTL: () => number;

  constructor(max: number, getTTL: () => number) {
    this.cache = new LRUCache<string, CacheEntry<T>>({ max });
    this.getTTL = getTTL;
  }

  get(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;

    if (Date.now() >= entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }

    return entry.value;
  }

  set(key: string, value: T): void {
    if (productSettingsContext.getStore()?.isCurrent() === false) return;
    const ttlMs = this.getTTL() * 1000;
    if (ttlMs <= 0) {
      this.cache.delete(key);
      return;
    }
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  delete(key: string): void {
    this.cache.delete(key);
  }

  clear(): void {
    this.cache.clear();
  }
}

interface CacheProcessState {
  databaseIdentity: string | null;
  extraClearHooks: Set<() => void>;
  searchSnapshotClearHooks: Set<() => void>;
  cachedMetadataTTL: number | null;
  lastTTLFetch: number;
  tvdbCache: DynamicTTLCache<TvdbData | TmdbMovieData>;
  metadataMissCache: LRUCache<string, { expiresAt: number }>;
  metadataInFlight: Map<string, Promise<unknown>>;
  cacheEpoch: number;
  pruneTimer: ReturnType<typeof setInterval> | undefined;
  inflightPrune: Promise<void> | null;
}

const cacheState = createProcessSingleton<CacheProcessState>("cache", () => ({
  databaseIdentity: getDatabaseCacheScope(),
  extraClearHooks: new Set<() => void>(),
  searchSnapshotClearHooks: new Set<() => void>(),
  cachedMetadataTTL: null,
  lastTTLFetch: 0,
  tvdbCache: new DynamicTTLCache<TvdbData | TmdbMovieData>(1000, getMetadataTTL),
  metadataMissCache: new LRUCache<string, { expiresAt: number }>({ max: 256 }),
  metadataInFlight: new Map<string, Promise<unknown>>(),
  cacheEpoch: 0,
  pruneTimer: undefined,
  inflightPrune: null,
}));

function syncCacheDatabaseIdentity(): void {
  const current = getDatabaseCacheScope();
  if (cacheState.databaseIdentity !== current) {
    cacheState.databaseIdentity = current;
    cacheState.cachedMetadataTTL = null;
    cacheState.lastTTLFetch = 0;
    cacheState.tvdbCache.clear();
    cacheState.metadataMissCache.clear();
  }
}

/** Allow upper layers (e.g. Pillar 3 source enrichment) to clear their memory cache without reverse imports in `src/lib/`. */
export function registerCacheClearHook(hook: () => void): void {
  cacheState.extraClearHooks.add(hook);
}

/** Register short-lived search/RSS pagination snapshot clear hooks without pulling Pillar 4 protocol graphs into `/api/settings`. */
export function registerSearchSnapshotClearHook(hook: () => void): void {
  cacheState.searchSnapshotClearHooks.add(hook);
}

export function clearSearchSnapshots(): void {
  for (const hook of cacheState.searchSnapshotClearHooks) {
    hook();
  }
}

async function fetchTTLSettings(): Promise<{ metadataTTL: number }> {
  syncCacheDatabaseIdentity();
  const now = Date.now();
  if (cacheState.cachedMetadataTTL !== null && now - cacheState.lastTTLFetch < TTL_CACHE_DURATION) {
    return { metadataTTL: cacheState.cachedMetadataTTL };
  }

  try {
    const configs = await prisma.config.findMany({
      where: { key: { in: ["cache.ttl.metadata"] } },
    });

    const configMap = new Map(configs.map((c) => [c.key, c.value]));
    const metadataTTLStr = configMap.get("cache.ttl.metadata");
    cacheState.cachedMetadataTTL = boundedTTL(
      metadataTTLStr,
      DEFAULT_METADATA_TTL,
      MAX_METADATA_TTL
    );
    cacheState.lastTTLFetch = now;
  } catch {
    // Fallback to defaults on error
    cacheState.cachedMetadataTTL = cacheState.cachedMetadataTTL ?? DEFAULT_METADATA_TTL;
  }

  return { metadataTTL: cacheState.cachedMetadataTTL };
}

export function getMetadataTTL(): number {
  const snapshot = productSettingsContext.getStore();
  if (snapshot) return Number(snapshot.values["cache.ttl.metadata"]);
  syncCacheDatabaseIdentity();
  return cacheState.cachedMetadataTTL ?? DEFAULT_METADATA_TTL;
}

// Initialize TTL settings
export async function initCacheTTL(): Promise<void> {
  await fetchTTLSettings();
}

// Clear TTL cache (call when settings change)
export function clearTTLCache(): void {
  cacheState.cachedMetadataTTL = null;
  cacheState.lastTTLFetch = 0;
  clearMetadataCaches();
}

// Shared bounded metadata storage; readers narrow the series/film union before use.
export const tvdbCache = cacheState.tvdbCache;

// Only definitive provider misses belong here. Authentication/network failures
// remain retryable and never become an empty-success cache entry.
const metadataMissCache = cacheState.metadataMissCache;

export function hasMetadataMiss(key: string): boolean {
  const entry = metadataMissCache.get(key);
  if (!entry) return false;
  if (Date.now() < entry.expiresAt) return true;
  metadataMissCache.delete(key);
  return false;
}

export function cacheMetadataMiss(key: string): void {
  const ttlMs = Math.min(getMetadataTTL() * 1000, 5 * 60 * 1000);
  if (ttlMs > 0) metadataMissCache.set(key, { expiresAt: Date.now() + ttlMs });
}

class MetadataConcurrencyError extends Error {
  constructor() {
    super("Metadata request capacity exceeded");
  }
}

export function cacheContextEpoch(): number {
  return cacheState.cacheEpoch;
}

/** Cache keys bind the provider, logical identity, DB instance and credentials. */
export function metadataCacheKey(source: string, identity: unknown, context: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify([cacheState.cacheEpoch, source, identity, getDatabaseCacheScope(), context])
    )
    .digest("hex");
}

export function coalesceMetadata<T>(key: string, load: () => Promise<T>): Promise<T> {
  const pending = cacheState.metadataInFlight.get(key);
  if (pending) return pending as Promise<T>;
  if (cacheState.metadataInFlight.size >= MAX_METADATA_IN_FLIGHT) {
    return Promise.reject(new MetadataConcurrencyError());
  }
  const promise = load().finally(() => {
    if (cacheState.metadataInFlight.get(key) === promise) cacheState.metadataInFlight.delete(key);
  });
  cacheState.metadataInFlight.set(key, promise);
  return promise;
}

export function clearMetadataCaches(): void {
  cacheState.cacheEpoch++;
  for (const hook of cacheState.extraClearHooks) {
    hook();
  }
  tvdbCache.clear();
  metadataMissCache.clear();
  // Keep old in-flight entries counted until they settle; their epoch-bound
  // keys can no longer be consumed after this invalidation.
}

export interface DatabaseCachePruneResult {
  skipped: boolean;
  sourceEnrichments: number;
  tvdbEpisodes: number;
  tvdbSeries: number;
  tmdbMovies: number;
  enqueueIntents: number;
}

/**
 * Prune expired reconstructible database cache rows across SQLite and PostgreSQL.
 * Deletes expired `TvdbEpisode` children explicitly before `TvdbSeries` parents so SQLite
 * (`@prisma/adapter-better-sqlite3` without `PRAGMA foreign_keys = ON`) never retains orphans.
 * Strict no-op when `PINGUFUNK_WRITES_ENABLED=0`.
 */
export async function pruneExpiredDatabaseCaches(
  now: Date = new Date()
): Promise<DatabaseCachePruneResult> {
  if (!writesEnabled()) {
    return {
      skipped: true,
      sourceEnrichments: 0,
      tvdbEpisodes: 0,
      tvdbSeries: 0,
      tmdbMovies: 0,
      enqueueIntents: 0,
    };
  }
  const expiredFilter = { expiresAt: { lte: now } };
  const [sourceEnrichments, tvdbEpisodes, tmdbMovies, enqueueIntents] = await Promise.all([
    prisma.sourceEnrichment.deleteMany({ where: expiredFilter }),
    prisma.tvdbEpisode.deleteMany({ where: { series: expiredFilter } }),
    prisma.tmdbMovie.deleteMany({ where: expiredFilter }),
    prisma.enqueueIntent.deleteMany({ where: expiredFilter }),
  ]);
  // Delete TvdbSeries only after child TvdbEpisode rows are gone to prevent SQLite orphans.
  const tvdbSeries = await prisma.tvdbSeries.deleteMany({ where: expiredFilter });
  return {
    skipped: false,
    sourceEnrichments: sourceEnrichments.count,
    tvdbEpisodes: tvdbEpisodes.count,
    tvdbSeries: tvdbSeries.count,
    tmdbMovies: tmdbMovies.count,
    enqueueIntents: enqueueIntents.count,
  };
}

/**
 * Periodically prune expired reconstructible DB caches independently of catalogue sync
 * so expired metadata/enrichment/intent rows are reclaimed even if Filmliste sync pauses.
 */
export function startDatabaseCachePruneScheduler(
  intervalMs: number = DATABASE_CACHE_PRUNE_INTERVAL_MS
): void {
  if (cacheState.pruneTimer) return;
  const boundedInterval = Math.max(10, Math.trunc(intervalMs));
  cacheState.pruneTimer = setInterval(() => {
    if (!writesEnabled() || cacheState.inflightPrune) return;
    const run = pruneExpiredDatabaseCaches()
      .then((result) => {
        const total =
          result.sourceEnrichments +
          result.tvdbEpisodes +
          result.tvdbSeries +
          result.tmdbMovies +
          result.enqueueIntents;
        if (!result.skipped && total > 0) {
          logger.info("Cache", "Pruned expired database cache rows", { ...result });
        }
      })
      .catch((error: unknown) => {
        logger.warn("Cache", "Periodic database cache prune failed", {
          ...describeError(error),
        });
      })
      .finally(() => {
        if (cacheState.inflightPrune === run) cacheState.inflightPrune = null;
      });
    cacheState.inflightPrune = run;
  }, boundedInterval);
  cacheState.pruneTimer.unref();
}

export async function stopDatabaseCachePruneScheduler(): Promise<void> {
  if (cacheState.pruneTimer) {
    clearInterval(cacheState.pruneTimer);
    cacheState.pruneTimer = undefined;
  }
  await cacheState.inflightPrune;
}
