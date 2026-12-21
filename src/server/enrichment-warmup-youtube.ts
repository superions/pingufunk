import { catalogueEntryToApiItem, type CatalogueStore } from "@/catalogue/types";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import { getSetting } from "@/lib/settings";
import type {
  InventoryEpisodeSnapshot,
  InventoryMovieSnapshot,
  InventorySeriesSnapshot,
} from "@/inventory/types";
import { boundYoutubeItems } from "@/orchestration/youtube/bindings";
import { readYoutubeCatalogueIndex } from "@/orchestration/youtube/registry-store";
import {
  getStoredEnrichments,
  isInNegativeCooldown,
  urlIdentityHash,
} from "@/sources/enrichment-store";
import { isStoredEnrichmentSettled } from "@/sources/facts-hydration";
import type { ApiResultItem } from "@/types";

export const MAX_WANTED_YOUTUBE_CANDIDATES_PER_RUN = 12;

function primaryUrl(item: ApiResultItem): string {
  return item.url_video_hd || item.url_video || item.url_video_low || item.url_website || "";
}

const RECENCY_LOOKAHEAD_MS = 7 * 86_400_000;

export interface WantedMediathekWarmupResult {
  /** Total distinct wanted Mediathek candidates inspected across series and movies. */
  matchedCount: number;
  /** Up to `cap` uncached, non-cooldown Mediathek candidates ready for chunked enrichment. */
  unenriched: ApiResultItem[];
}

function episodeRecencyMs(
  episode: { airDateUtc?: Date | null; airDate?: string | null } | undefined,
  cutoffMs: number
): number {
  if (!episode) return -1;
  const raw =
    episode.airDateUtc instanceof Date
      ? episode.airDateUtc.getTime()
      : episode.airDate
        ? Date.parse(`${episode.airDate}T00:00:00Z`)
        : Number.NaN;
  if (!Number.isFinite(raw) || raw > cutoffMs) return -1;
  return raw;
}

async function collectUnsettledCatalogueCandidates(
  store: CatalogueStore,
  terms: string[],
  limit: number,
  cap: number,
  seenHashes: Set<string>,
  unenriched: ApiResultItem[]
): Promise<void> {
  const freshItems: Array<{ hash: string; url: string; item: ApiResultItem }> = [];
  for (const term of terms.slice(0, 2)) {
    const entries = await store.search({
      queries: [{ fields: ["topic", "title"], query: term }],
      limit,
      sortBy: "broadcastAt",
      sortOrder: "desc",
    });
    for (const entry of entries) {
      const apiItem = catalogueEntryToApiItem(entry);
      const url = primaryUrl(apiItem);
      if (!url) continue;
      const hash = urlIdentityHash(url);
      if (seenHashes.has(hash)) continue;
      seenHashes.add(hash);
      if (!isInNegativeCooldown(hash)) {
        freshItems.push({ hash, url, item: apiItem });
      }
    }
  }
  if (freshItems.length === 0 || unenriched.length >= cap) return;
  const stored = await getStoredEnrichments(freshItems.map((entry) => entry.url));
  for (const { hash, url, item } of freshItems) {
    if (unenriched.length >= cap) break;
    const row = stored.get(hash);
    if (!isStoredEnrichmentSettled(item, row, url)) {
      unenriched.push(item);
    }
  }
}

/**
 * Collect wanted missing Mediathek candidates joined locally against CatalogueStore.
 * Prioritizes series with the most recently aired missing episodes and only counts genuinely
 * uncached items against `cap` so already-warm series never starve the rest of the library.
 */
export async function collectWantedMediathekCandidates(
  store: CatalogueStore,
  wantedEpisodes: ReadonlyArray<{
    series: { tvdbId: number; title: string; aliases: string[] };
    episode?: { airDateUtc?: Date | null; airDate?: string | null };
  }>,
  wantedMovies: ReadonlyArray<{ title: string; originalTitle: string | null; aliases: string[] }>,
  cap: number,
  signal?: AbortSignal
): Promise<WantedMediathekWarmupResult> {
  const seenHashes = new Set<string>();
  const unenriched: ApiResultItem[] = [];
  if (cap <= 0 || signal?.aborted) return { matchedCount: 0, unenriched };

  const cutoffMs = Date.now() + RECENCY_LOOKAHEAD_MS;
  const seriesByTvdbId = new Map<
    number,
    { series: { tvdbId: number; title: string; aliases: string[] }; latestAirMs: number }
  >();
  for (const { series, episode } of wantedEpisodes) {
    const airMs = episodeRecencyMs(episode, cutoffMs);
    const existing = seriesByTvdbId.get(series.tvdbId);
    if (!existing) {
      seriesByTvdbId.set(series.tvdbId, { series, latestAirMs: airMs });
    } else if (airMs > existing.latestAirMs) {
      existing.latestAirMs = airMs;
    }
  }
  const orderedSeries = [...seriesByTvdbId.values()].sort(
    (a, b) => b.latestAirMs - a.latestAirMs || a.series.tvdbId - b.series.tvdbId
  );

  for (const { series } of orderedSeries) {
    if (signal?.aborted || unenriched.length >= cap) break;
    const terms = [
      ...new Set([series.title, ...series.aliases].map((t) => t.trim()).filter(Boolean)),
    ];
    await collectUnsettledCatalogueCandidates(store, terms, 40, cap, seenHashes, unenriched);
  }
  for (const movie of wantedMovies) {
    if (signal?.aborted || unenriched.length >= cap) break;
    const terms = [
      ...new Set(
        [movie.title, movie.originalTitle, ...movie.aliases]
          .map((t) => t?.trim() ?? "")
          .filter(Boolean)
      ),
    ];
    await collectUnsettledCatalogueCandidates(store, terms, 20, cap, seenHashes, unenriched);
  }
  return { matchedCount: seenHashes.size, unenriched };
}

export interface WantedYoutubeWarmupResult {
  /** Total matched wanted YouTube candidates observed in the current index. */
  matchedCount: number;
  /** Up to 12 uncached, non-cooldown YouTube candidates ready for sub-chunk warmup. */
  unenriched: ApiResultItem[];
}

/**
 * Resolve missing monitored Sonarr episodes and Radarr movies against bound YouTube mappings
 * when `provider.youtube.enabled === "true"` and the YouTube catalogue index is current.
 * Returns at most 12 uncached videos per warmup run so background yt-dlp work stays bounded.
 */
export async function collectWantedYoutubeCandidates(
  wantedEpisodes: ReadonlyArray<{
    series: Pick<InventorySeriesSnapshot, "tvdbId">;
    episode: Pick<InventoryEpisodeSnapshot, "seasonNumber" | "episodeNumber">;
  }>,
  wantedMovies: ReadonlyArray<Pick<InventoryMovieSnapshot, "tmdbId">>,
  signal?: AbortSignal,
  maxUncached = MAX_WANTED_YOUTUBE_CANDIDATES_PER_RUN
): Promise<WantedYoutubeWarmupResult> {
  if (signal?.aborted || maxUncached <= 0) return { matchedCount: 0, unenriched: [] };
  if ((await getSetting("provider.youtube.enabled")) !== "true") {
    return { matchedCount: 0, unenriched: [] };
  }

  const wantedTvdbIds = new Set<number>();
  const wantedEpisodeKeys = new Set<string>();
  for (const { series, episode } of wantedEpisodes) {
    wantedTvdbIds.add(series.tvdbId);
    wantedEpisodeKeys.add(`${series.tvdbId}:${episode.seasonNumber}:${episode.episodeNumber}`);
  }
  const wantedMovieTmdbIds = new Set<number>(wantedMovies.map((movie) => movie.tmdbId));
  if (wantedTvdbIds.size === 0 && wantedMovieTmdbIds.size === 0) {
    return { matchedCount: 0, unenriched: [] };
  }

  let index: Awaited<ReturnType<typeof readYoutubeCatalogueIndex>>;
  try {
    index = await readYoutubeCatalogueIndex();
  } catch (error) {
    logger.warn("EnrichmentWorker", "YouTube catalogue index unavailable during warmup", {
      ...describeError(error),
    });
    return { matchedCount: 0, unenriched: [] };
  }
  if (!index.enabled || !index.indexed || !index.current) {
    return { matchedCount: 0, unenriched: [] };
  }

  const enabledChannels = new Set(
    index.registry.channels.filter((channel) => channel.enabled).map((channel) => channel.id)
  );
  const relevantMappings = index.registry.programMappings.filter(
    (mapping) =>
      mapping.enabled &&
      enabledChannels.has(mapping.channelId) &&
      ((mapping.kind === "series" && wantedTvdbIds.has(mapping.targetId)) ||
        (mapping.kind === "movie" && wantedMovieTmdbIds.has(mapping.targetId)))
  );
  if (relevantMappings.length === 0) return { matchedCount: 0, unenriched: [] };

  const matchedByHash = new Map<string, ApiResultItem>();
  for (const mapping of relevantMappings) {
    if (signal?.aborted) break;
    try {
      const bound = await boundYoutubeItems(index, mapping, new HttpRequestBudget(12, 10_000));
      for (const item of bound) {
        const ref = item.sourceRef;
        if (!ref || !item.url_website) continue;
        const isWanted =
          ref.programme.kind === "series"
            ? wantedEpisodeKeys.has(
                `${ref.programme.targetId}:${ref.programme.season}:${ref.programme.episode}`
              )
            : wantedMovieTmdbIds.has(ref.programme.targetId);
        if (!isWanted) continue;
        const hash = urlIdentityHash(item.url_website);
        if (!matchedByHash.has(hash)) matchedByHash.set(hash, item);
      }
    } catch (error) {
      logger.warn("EnrichmentWorker", "Skipping YouTube mapping during wanted warmup", {
        mappingKind: mapping.kind,
        targetId: mapping.targetId,
        ...describeError(error),
      });
    }
  }

  const matched = [...matchedByHash.values()];
  if (matched.length === 0 || signal?.aborted) {
    return { matchedCount: matched.length, unenriched: [] };
  }

  const stored = await getStoredEnrichments(matched.map((item) => item.url_website));
  const unenriched: ApiResultItem[] = [];
  for (const item of matched) {
    if (unenriched.length >= maxUncached) break;
    const hash = urlIdentityHash(item.url_website);
    if (isInNegativeCooldown(hash)) continue;
    const row = stored.get(hash);
    if (isStoredEnrichmentSettled(item, row, item.url_website)) continue;
    unenriched.push(item);
  }
  return { matchedCount: matched.length, unenriched };
}
