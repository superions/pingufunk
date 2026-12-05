import { resolutionBucket } from "@/services/rendition-quality";
import { getCatalogueStore } from "@/catalogue/store";
import {
  catalogueEntryToApiItem,
  normalizeCatalogueText,
  type CatalogueStore,
} from "@/catalogue/types";
import { getStoredEnrichments, urlIdentityHash } from "@/sources/enrichment-store";
import { youtubeSearchAdapter } from "@/sources/youtube/search";
import { listArrMovieSnapshots, listWantedArrEpisodes } from "./store";
import type { ApiResultItem } from "@/types";

export interface SourceAvailabilityBadge {
  source: string;
  sourceModule: string;
  resolution: string | null;
  audioLanguage: string | null;
  adOrOvOnly: boolean;
  label: string;
  url: string;
}

export interface WantedSeriesAvailability {
  kind: "series";
  tvdbId: number;
  title: string;
  missingEpisodeCount: number;
  sampleEpisodes: Array<{
    seasonNumber: number;
    episodeNumber: number;
    title: string;
    airDate: string | null;
  }>;
  status: "available" | "ad_or_ov_only" | "not_found";
  sources: SourceAvailabilityBadge[];
  searchHref: string;
  syncedAt: string;
}

export interface WantedMovieAvailability {
  kind: "movie";
  tmdbId: number;
  imdbId: string | null;
  title: string;
  year: number | null;
  status: "available" | "ad_or_ov_only" | "not_found";
  sources: SourceAvailabilityBadge[];
  searchHref: string;
  syncedAt: string;
}

export interface InventoryAvailabilityResponse {
  series: WantedSeriesAvailability[];
  movies: WantedMovieAvailability[];
  summary: {
    wantedSeriesCount: number;
    wantedEpisodeCount: number;
    wantedMovieCount: number;
    availableSeriesCount: number;
    availableMovieCount: number;
    catalogueItemCount: number;
  };
}

function primaryUrl(item: ApiResultItem): string {
  return item.url_video_hd || item.url_video || item.url_video_low || item.url_website || "";
}

function sourceDisplayName(channel: string, sourceModule?: string): string {
  if (sourceModule === "youtube") return "YouTube";
  if (sourceModule === "arte" || /^arte/i.test(channel)) return "ARTE";
  if (sourceModule === "srf" || /^srf/i.test(channel)) return "SRF";
  if (sourceModule === "ard") return channel || "ARD";
  return channel || "Mediathek";
}

function buildSourceBadges(
  items: ApiResultItem[],
  enrichmentMap: Awaited<ReturnType<typeof getStoredEnrichments>>
): { status: "available" | "ad_or_ov_only" | "not_found"; badges: SourceAvailabilityBadge[] } {
  if (items.length === 0) {
    return { status: "not_found", badges: [] };
  }
  const bySource = new Map<string, SourceAvailabilityBadge>();
  let hasStandardAvailable = false;

  for (const item of items) {
    const url = primaryUrl(item);
    const hash = url ? urlIdentityHash(url) : "";
    const enriched = hash ? enrichmentMap.get(hash) : undefined;
    const isYoutube = item.sourceProviderId === "youtube";
    const sourceModule = isYoutube ? "youtube" : (enriched?.sourceModule ?? "generic");
    const source = sourceDisplayName(item.channel, sourceModule);
    const resolution =
      enriched?.width && enriched?.height
        ? resolutionBucket(enriched.width, enriched.height)
        : null;
    const resLabel = resolution && resolution !== "UNKNOWN" ? resolution : null;
    const audioLanguage = enriched?.audioLanguage ?? (isYoutube ? "de" : null);
    const isAdOrOvOnly = Boolean(
      enriched &&
      (enriched.audioDescription ||
        enriched.signLanguage ||
        (enriched.originalVersion && audioLanguage !== "de"))
    );
    if (!isAdOrOvOnly) hasStandardAvailable = true;

    const parts = [source];
    if (resLabel) parts.push(resLabel);
    if (isAdOrOvOnly) {
      parts.push(
        enriched?.audioDescription ? "nur AD" : enriched?.signLanguage ? "nur DGS" : "nur OV"
      );
    } else if (audioLanguage) {
      parts.push(audioLanguage.toUpperCase());
    }
    const label = parts.join(" ");
    const key = `${source}:${isAdOrOvOnly ? "alt" : "std"}`;
    const existing = bySource.get(key);
    // Prefer higher resolution or enriched entries for the same broadcaster.
    if (!existing || (!existing.resolution && resLabel)) {
      bySource.set(key, {
        source,
        sourceModule,
        resolution: resLabel,
        audioLanguage,
        adOrOvOnly: isAdOrOvOnly,
        label,
        url,
      });
    }
  }

  const badges = [...bySource.values()];
  return {
    status: hasStandardAvailable ? "available" : "ad_or_ov_only",
    badges,
  };
}

/**
 * Derive per-source availability purely from ArrInventory (Säule 2) × CatalogueStore + YouTube (Säule 3b)
 * × SourceEnrichment (Säule 3a). Never stores or mutates an independent ownership state.
 */
export async function computeInventoryAvailability(options?: {
  store?: CatalogueStore;
  type?: "all" | "series" | "movies";
  availability?: "all" | "available" | "not_found";
}): Promise<InventoryAvailabilityResponse> {
  const store = options?.store ?? getCatalogueStore();
  const typeFilter = options?.type ?? "all";
  const availFilter = options?.availability ?? "all";

  const [catalogueStatus, wantedEpisodes, wantedMovies, youtubeItems] = await Promise.all([
    store.status().catch(() => ({ itemCount: 0 })),
    typeFilter === "movies" ? Promise.resolve([]) : listWantedArrEpisodes(),
    typeFilter === "series"
      ? Promise.resolve([])
      : listArrMovieSnapshots({ monitoredOnly: true, missingOnly: true }),
    youtubeSearchAdapter
      .searchWindow([], 500, { deferLanguageSelection: true }, true)
      .then((res) => res.items)
      .catch(() => [] as ApiResultItem[]),
  ]);

  // Group wanted episodes by series tvdbId.
  const seriesGroups = new Map<
    number,
    {
      title: string;
      aliases: string[];
      syncedAt: Date;
      episodes: Array<{
        seasonNumber: number;
        episodeNumber: number;
        title: string;
        airDate: string | null;
      }>;
    }
  >();
  for (const { series, episode } of wantedEpisodes) {
    let group = seriesGroups.get(series.tvdbId);
    if (!group) {
      group = {
        title: series.title,
        aliases: series.aliases,
        syncedAt: series.syncedAt,
        episodes: [],
      };
      seriesGroups.set(series.tvdbId, group);
    }
    group.episodes.push({
      seasonNumber: episode.seasonNumber,
      episodeNumber: episode.episodeNumber,
      title: episode.title,
      airDate: episode.airDate,
    });
  }

  // Gather candidate items from local CatalogueStore + YouTube catalogue.
  const seriesCandidates = new Map<number, ApiResultItem[]>();
  const movieCandidates = new Map<number, ApiResultItem[]>();
  const allUrls: string[] = [];

  for (const [tvdbId, group] of seriesGroups) {
    const terms = [
      ...new Set([group.title, ...group.aliases].map((t) => t.trim()).filter(Boolean)),
    ];
    const items: ApiResultItem[] = [];
    if (catalogueStatus.itemCount > 0) {
      for (const term of terms.slice(0, 2)) {
        const entries = await store.search({
          queries: [{ fields: ["topic", "title"], query: term }],
          limit: 30,
          sortBy: "broadcastAt",
          sortOrder: "desc",
        });
        for (const entry of entries) items.push(catalogueEntryToApiItem(entry));
      }
    }
    const normTerms = terms.map(normalizeCatalogueText).filter(Boolean);
    for (const yt of youtubeItems) {
      const boundSeries =
        yt.sourceRef?.programme.kind === "series" && yt.sourceRef.programme.targetId === tvdbId;
      const ytText = normalizeCatalogueText(`${yt.topic} ${yt.title}`);
      if (boundSeries || normTerms.some((term) => term.length >= 3 && ytText.includes(term))) {
        items.push(yt);
      }
    }
    const deduped = [...new Map(items.map((item) => [primaryUrl(item), item])).values()];
    seriesCandidates.set(tvdbId, deduped);
    for (const item of deduped) {
      const url = primaryUrl(item);
      if (url) allUrls.push(url);
    }
  }

  for (const movie of wantedMovies) {
    const terms = [
      ...new Set(
        [movie.title, movie.originalTitle, ...movie.aliases].map((t) => t.trim()).filter(Boolean)
      ),
    ];
    const items: ApiResultItem[] = [];
    if (catalogueStatus.itemCount > 0) {
      for (const term of terms.slice(0, 2)) {
        const entries = await store.search({
          queries: [{ fields: ["topic", "title"], query: term }],
          limit: 20,
          sortBy: "broadcastAt",
          sortOrder: "desc",
        });
        for (const entry of entries) items.push(catalogueEntryToApiItem(entry));
      }
    }
    const normTerms = terms.map(normalizeCatalogueText).filter(Boolean);
    for (const yt of youtubeItems) {
      const boundMovie =
        yt.sourceRef?.programme.kind === "movie" &&
        yt.sourceRef.programme.targetId === movie.tmdbId;
      const ytText = normalizeCatalogueText(`${yt.topic} ${yt.title}`);
      if (boundMovie || normTerms.some((term) => term.length >= 3 && ytText.includes(term))) {
        items.push(yt);
      }
    }
    const deduped = [...new Map(items.map((item) => [primaryUrl(item), item])).values()];
    movieCandidates.set(movie.tmdbId, deduped);
    for (const item of deduped) {
      const url = primaryUrl(item);
      if (url) allUrls.push(url);
    }
  }

  const enrichmentMap = await getStoredEnrichments(allUrls);

  const allSeriesResults: WantedSeriesAvailability[] = [];
  for (const [tvdbId, group] of seriesGroups) {
    const { status, badges } = buildSourceBadges(seriesCandidates.get(tvdbId) ?? [], enrichmentMap);
    allSeriesResults.push({
      kind: "series",
      tvdbId,
      title: group.title,
      missingEpisodeCount: group.episodes.length,
      sampleEpisodes: group.episodes.slice(0, 5),
      status,
      sources: badges,
      searchHref: `/search?q=${encodeURIComponent(group.title)}`,
      syncedAt: group.syncedAt.toISOString(),
    });
  }

  const allMovieResults: WantedMovieAvailability[] = [];
  for (const movie of wantedMovies) {
    const { status, badges } = buildSourceBadges(
      movieCandidates.get(movie.tmdbId) ?? [],
      enrichmentMap
    );
    allMovieResults.push({
      kind: "movie",
      tmdbId: movie.tmdbId,
      imdbId: movie.imdbId,
      title: movie.title,
      year: movie.year,
      status,
      sources: badges,
      searchHref: `/movies?q=${encodeURIComponent(movie.title)}`,
      syncedAt: movie.syncedAt.toISOString(),
    });
  }

  const matchesFilter = (status: "available" | "ad_or_ov_only" | "not_found") => {
    if (availFilter === "all") return true;
    if (availFilter === "available") return status === "available" || status === "ad_or_ov_only";
    return status === "not_found";
  };

  return {
    series: allSeriesResults.filter((item) => matchesFilter(item.status)),
    movies: allMovieResults.filter((item) => matchesFilter(item.status)),
    summary: {
      wantedSeriesCount: allSeriesResults.length,
      wantedEpisodeCount: wantedEpisodes.length,
      wantedMovieCount: allMovieResults.length,
      availableSeriesCount: allSeriesResults.filter((s) => s.status === "available").length,
      availableMovieCount: allMovieResults.filter((m) => m.status === "available").length,
      catalogueItemCount: catalogueStatus.itemCount,
    },
  };
}
