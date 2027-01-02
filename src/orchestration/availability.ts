import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { isArrMoviePreRelease } from "@/lib/arr-movie-status";
import { configuredSetting } from "@/lib/settings-schema";
import { getCatalogueStore } from "@/catalogue/store";
import {
  catalogueEntryToApiItem,
  normalizeCatalogueText,
  type CatalogueStore,
} from "@/catalogue/types";
import { primaryItemUrl } from "@/sources/enrichment-renditions";
import { getStoredEnrichments } from "@/sources/enrichment-store";
import { youtubeSearchAdapter } from "@/orchestration/youtube/search";
import { listArrMovieSnapshots, listWantedArrEpisodes } from "@/inventory/store";
import type { ApiResultItem } from "@/types";
import {
  buildSeriesAvailabilitySearchTerms,
  buildSourceBadges,
  EXPIRING_SOON_DAYS,
  isWithinDays,
  loadBatchedSeriesAvailabilityContext,
  type SourceAvailabilityBadge,
} from "./availability-context";
import {
  buildMatchExplainHref,
  computeSeriesEpisodeAvailability,
  deriveSeriesAvailabilitySummary,
  type MatchBlockReason,
  type SeriesAvailabilityStatus,
  type WantedEpisodeAvailability,
  type WantedEpisodeInput,
} from "./episode-availability";
import {
  buildMovieAvailabilitySearchTerms,
  evaluateMovieAvailability,
  type MovieMatchBlockReason,
} from "./movie-availability";

export type { MatchBlockReason, MovieMatchBlockReason };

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
  episodes: WantedEpisodeAvailability[];
  status: SeriesAvailabilityStatus;
  blockReason?: MatchBlockReason;
  earliestAvailableUntil: string | null;
  sources: SourceAvailabilityBadge[];
  searchHref: string;
  matchExplainHref: string;
  syncedAt: string;
}

export interface WantedMovieAvailability {
  kind: "movie";
  tmdbId: number;
  imdbId: string | null;
  title: string;
  year: number | null;
  releaseStatus?: string | null;
  minimumAvailability?: string | null;
  status: SeriesAvailabilityStatus;
  blockReason?: MovieMatchBlockReason;
  earliestAvailableUntil: string | null;
  sources: SourceAvailabilityBadge[];
  searchHref: string;
  matchExplainHref: string;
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
    expiringSoonCount: number;
    catalogueItemCount: number;
  };
}

/**
 * Derive per-source availability purely from ArrInventory (Säule 2) × CatalogueStore + YouTube (Säule 3b)
 * × SourceEnrichment (Säule 3a). Never stores or mutates an independent ownership state.
 */
export async function computeInventoryAvailability(options?: {
  store?: CatalogueStore;
  type?: "all" | "series" | "movies";
  availability?: "all" | "available" | "match_blocked" | "not_found";
  expiringWithinDays?: number;
  now?: Date;
}): Promise<InventoryAvailabilityResponse> {
  const store = options?.store ?? getCatalogueStore();
  const typeFilter = options?.type ?? "all";
  const availFilter = options?.availability ?? "all";
  const expiringWithinDays =
    typeof options?.expiringWithinDays === "number" &&
    Number.isInteger(options.expiringWithinDays) &&
    options.expiringWithinDays >= 1 &&
    options.expiringWithinDays <= 90
      ? options.expiringWithinDays
      : undefined;
  const nowMs = (options?.now ?? new Date()).getTime();

  const [
    catalogueStatus,
    wantedEpisodes,
    wantedMovies,
    youtubeItems,
    minDuration,
    rawTolerance,
    rawMovieTolerance,
    rawMovieYearTolerance,
  ] = await Promise.all([
    store.status().catch(() => ({ itemCount: 0 })),
    typeFilter === "movies" ? Promise.resolve([]) : listWantedArrEpisodes(),
    typeFilter === "series"
      ? Promise.resolve([])
      : listArrMovieSnapshots({ monitoredOnly: true, missingOnly: true }),
    youtubeSearchAdapter
      .searchWindow([], 500, { deferLanguageSelection: true })
      .then((res) => res.items)
      .catch(() => [] as ApiResultItem[]),
    getMinDurationSeconds().catch(() => 300),
    getSetting("matching.sonarr.tolerancePercent").catch(() => null),
    getSetting("matching.movie.tolerancePercent").catch(() => null),
    getSetting("matching.movie.yearTolerance").catch(() => null),
  ]);
  const sonarrTolerance = Number(
    configuredSetting("matching.sonarr.tolerancePercent", rawTolerance)
  );
  const movieTolerance = Number(
    configuredSetting("matching.movie.tolerancePercent", rawMovieTolerance)
  );
  const movieYearTolerance = Number(
    configuredSetting("matching.movie.yearTolerance", rawMovieYearTolerance)
  );

  const seriesGroups = new Map<
    number,
    {
      title: string;
      aliases: string[];
      seriesType: "standard" | "daily" | "anime";
      syncedAt: Date;
      episodes: WantedEpisodeInput[];
    }
  >();
  for (const { series, episode } of wantedEpisodes) {
    let group = seriesGroups.get(series.tvdbId);
    if (!group) {
      group = {
        title: series.title,
        aliases: series.aliases,
        seriesType: series.seriesType,
        syncedAt: series.syncedAt,
        episodes: [],
      };
      seriesGroups.set(series.tvdbId, group);
    }
    group.episodes.push({
      seasonNumber: episode.seasonNumber,
      episodeNumber: episode.episodeNumber,
      absoluteEpisodeNumber: episode.absoluteEpisodeNumber,
      title: episode.title,
      airDate: episode.airDate,
      runtimeMinutes: episode.runtimeMinutes,
    });
  }

  const batchedContext = await loadBatchedSeriesAvailabilityContext(
    [...seriesGroups.keys()],
    sonarrTolerance
  );

  const seriesCandidates = new Map<number, ApiResultItem[]>();
  const movieCandidates = new Map<number, ApiResultItem[]>();
  const allUrls: string[] = [];

  for (const [tvdbId, group] of seriesGroups) {
    const extraAliases = batchedContext.extraAliasesBySeries.get(tvdbId) ?? [];
    const ruleTopics = batchedContext.ruleTopicsBySeries.get(tvdbId) ?? [];
    const terms = buildSeriesAvailabilitySearchTerms(
      group.title,
      group.aliases,
      extraAliases,
      ruleTopics
    );
    const items: ApiResultItem[] = [];
    if (catalogueStatus.itemCount > 0) {
      for (const term of terms) {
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
    const deduped = [...new Map(items.map((item) => [primaryItemUrl(item), item])).values()];
    seriesCandidates.set(tvdbId, deduped);
    for (const item of deduped) {
      const url = primaryItemUrl(item);
      if (url) allUrls.push(url);
    }
  }

  for (const movie of wantedMovies) {
    // Unreleased pre-theatrical/announced/deleted titles cannot exist in public Mediatheken yet;
    // skip FTS queries to avoid wasted work and false title collisions with older remakes.
    if (isArrMoviePreRelease(movie.status)) {
      movieCandidates.set(movie.tmdbId, []);
      continue;
    }
    const terms = buildMovieAvailabilitySearchTerms(
      movie.title,
      movie.originalTitle,
      movie.aliases
    );
    const items: ApiResultItem[] = [];
    if (catalogueStatus.itemCount > 0) {
      for (const term of terms) {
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
    const deduped = [...new Map(items.map((item) => [primaryItemUrl(item), item])).values()];
    movieCandidates.set(movie.tmdbId, deduped);
    for (const item of deduped) {
      const url = primaryItemUrl(item);
      if (url) allUrls.push(url);
    }
  }

  const enrichmentMap = await getStoredEnrichments(allUrls);
  const buildBadges = (items: ApiResultItem[]) => buildSourceBadges(items, enrichmentMap, nowMs);

  const allSeriesResults: WantedSeriesAvailability[] = [];
  for (const [tvdbId, group] of seriesGroups) {
    const candidates = seriesCandidates.get(tvdbId) ?? [];
    const extraAliases = batchedContext.extraAliasesBySeries.get(tvdbId) ?? [];
    const ruleTopics = batchedContext.ruleTopicsBySeries.get(tvdbId) ?? [];
    const matchContext = {
      title: group.title,
      aliases: [...new Set([...group.aliases, ...extraAliases])],
      ruleTopics,
      seriesType: group.seriesType,
      hasExplicitAbsoluteNumbers: batchedContext.hasExplicitAbsoluteNumbersBySeries.has(tvdbId),
      duplicateAbsoluteNumbers: batchedContext.duplicateAbsoluteNumbersBySeries.get(tvdbId),
      seasonConsistentRuntimes: batchedContext.seasonRuntimesBySeries.get(tvdbId),
      minDurationSeconds: minDuration,
      tolerancePercent: sonarrTolerance,
    };
    const episodes = computeSeriesEpisodeAvailability(
      tvdbId,
      group.episodes,
      candidates,
      buildBadges,
      matchContext
    );
    const seriesSummary = deriveSeriesAvailabilitySummary(episodes, candidates, buildBadges);
    allSeriesResults.push({
      kind: "series",
      tvdbId,
      title: group.title,
      missingEpisodeCount: group.episodes.length,
      sampleEpisodes: group.episodes.slice(-5),
      episodes,
      status: seriesSummary.status,
      ...(seriesSummary.blockReason ? { blockReason: seriesSummary.blockReason } : {}),
      earliestAvailableUntil: seriesSummary.earliestAvailableUntil,
      sources: seriesSummary.sources,
      searchHref: `/search?q=${encodeURIComponent(group.title)}`,
      matchExplainHref: buildMatchExplainHref({ kind: "series", tvdbId }),
      syncedAt: group.syncedAt.toISOString(),
    });
  }

  const allMovieResults: WantedMovieAvailability[] = [];
  for (const movie of wantedMovies) {
    const evaluated = await evaluateMovieAvailability(
      movie,
      movieCandidates.get(movie.tmdbId) ?? [],
      buildBadges,
      {
        minDurationSeconds: minDuration,
        tolerancePercent: movieTolerance,
        yearTolerance: movieYearTolerance,
      }
    );
    allMovieResults.push({
      kind: "movie",
      tmdbId: movie.tmdbId,
      imdbId: movie.imdbId,
      title: movie.title,
      year: movie.year,
      ...(movie.status ? { releaseStatus: movie.status } : {}),
      ...(movie.minimumAvailability ? { minimumAvailability: movie.minimumAvailability } : {}),
      status: evaluated.status,
      ...(evaluated.blockReason ? { blockReason: evaluated.blockReason } : {}),
      earliestAvailableUntil: evaluated.earliestAvailableUntil,
      sources: evaluated.sources,
      searchHref: `/search?type=movies&q=${encodeURIComponent(movie.title)}`,
      matchExplainHref: buildMatchExplainHref({ kind: "movie", tmdbId: movie.tmdbId }),
      syncedAt: movie.syncedAt.toISOString(),
    });
  }

  const matchesFilter = (status: SeriesAvailabilityStatus, earliest: string | null) => {
    if (expiringWithinDays !== undefined && !isWithinDays(earliest, nowMs, expiringWithinDays)) {
      return false;
    }
    if (availFilter === "all") return true;
    if (availFilter === "available") return status === "available" || status === "ad_or_ov_only";
    if (availFilter === "match_blocked") return status === "match_blocked";
    return status === "not_found";
  };

  const sortByExpiryAsc = <T extends { earliestAvailableUntil: string | null; title: string }>(
    list: T[]
  ): T[] => {
    if (expiringWithinDays === undefined) return list;
    return [...list].sort((a, b) => {
      const ta = a.earliestAvailableUntil
        ? Date.parse(a.earliestAvailableUntil)
        : Number.MAX_SAFE_INTEGER;
      const tb = b.earliestAvailableUntil
        ? Date.parse(b.earliestAvailableUntil)
        : Number.MAX_SAFE_INTEGER;
      return ta !== tb ? ta - tb : a.title.localeCompare(b.title, "de");
    });
  };

  const expiringSoonCount =
    allSeriesResults.filter(
      (s) =>
        (s.status === "available" || s.status === "ad_or_ov_only") &&
        isWithinDays(s.earliestAvailableUntil, nowMs, EXPIRING_SOON_DAYS)
    ).length +
    allMovieResults.filter(
      (m) =>
        (m.status === "available" || m.status === "ad_or_ov_only") &&
        isWithinDays(m.earliestAvailableUntil, nowMs, EXPIRING_SOON_DAYS)
    ).length;

  return {
    series: sortByExpiryAsc(
      allSeriesResults.filter((item) => matchesFilter(item.status, item.earliestAvailableUntil))
    ),
    movies: sortByExpiryAsc(
      allMovieResults.filter((item) => matchesFilter(item.status, item.earliestAvailableUntil))
    ),
    summary: {
      wantedSeriesCount: allSeriesResults.length,
      wantedEpisodeCount: wantedEpisodes.length,
      wantedMovieCount: allMovieResults.length,
      availableSeriesCount: allSeriesResults.filter((s) => s.status === "available").length,
      availableMovieCount: allMovieResults.filter((m) => m.status === "available").length,
      expiringSoonCount,
      catalogueItemCount: catalogueStatus.itemCount,
    },
  };
}
