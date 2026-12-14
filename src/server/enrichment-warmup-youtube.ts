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

async function collectCatalogueCandidates(
  store: CatalogueStore,
  terms: string[],
  limit: number,
  cap: number,
  candidateByHash: Map<string, ApiResultItem>
): Promise<void> {
  for (const term of terms.slice(0, 2)) {
    if (candidateByHash.size >= cap) break;
    const entries = await store.search({
      queries: [{ fields: ["topic", "title"], query: term }],
      limit,
      sortBy: "broadcastAt",
      sortOrder: "desc",
    });
    for (const entry of entries) {
      if (candidateByHash.size >= cap) break;
      const apiItem = catalogueEntryToApiItem(entry);
      const url = primaryUrl(apiItem);
      if (!url) continue;
      const hash = urlIdentityHash(url);
      if (!candidateByHash.has(hash)) candidateByHash.set(hash, apiItem);
    }
  }
}

/** Collect wanted missing Mediathek candidates joined locally against CatalogueStore. */
export async function collectWantedMediathekCandidates(
  store: CatalogueStore,
  wantedEpisodes: ReadonlyArray<{ series: { tvdbId: number; title: string; aliases: string[] } }>,
  wantedMovies: ReadonlyArray<{ title: string; originalTitle: string | null; aliases: string[] }>,
  cap: number,
  signal?: AbortSignal
): Promise<ApiResultItem[]> {
  const candidateByHash = new Map<string, ApiResultItem>();
  const seenSeries = new Set<number>();
  for (const { series } of wantedEpisodes) {
    if (signal?.aborted || candidateByHash.size >= cap) break;
    if (seenSeries.has(series.tvdbId)) continue;
    seenSeries.add(series.tvdbId);
    const terms = [
      ...new Set([series.title, ...series.aliases].map((t) => t.trim()).filter(Boolean)),
    ];
    await collectCatalogueCandidates(store, terms, 40, cap, candidateByHash);
  }
  for (const movie of wantedMovies) {
    if (signal?.aborted || candidateByHash.size >= cap) break;
    const terms = [
      ...new Set(
        [movie.title, movie.originalTitle, ...movie.aliases]
          .map((t) => t?.trim() ?? "")
          .filter(Boolean)
      ),
    ];
    await collectCatalogueCandidates(store, terms, 20, cap, candidateByHash);
  }
  return [...candidateByHash.values()];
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
