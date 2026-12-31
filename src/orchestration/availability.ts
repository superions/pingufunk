import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { readArrTagFilter } from "@/lib/arr-tag-filter";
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
  type AvailabilityEnqueueCandidate,
  type BuildAvailabilityEnqueueFn,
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

export type { AvailabilityEnqueueCandidate, MatchBlockReason, MovieMatchBlockReason };

/** Bounded parallelism for deduplicated catalogue lookups (avoids serial query storms & PG pool saturation). */
const CATALOGUE_AVAILABILITY_CONCURRENCY = 6;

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
  cutoffUnmetCount?: number;
  suggestedTopic?: string;
  suggestedChannel?: string;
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
  isAvailable?: boolean;
  cutoffUnmet?: boolean;
  currentQuality?: string | null;
  status: SeriesAvailabilityStatus;
  blockReason?: MovieMatchBlockReason;
  earliestAvailableUntil: string | null;
  sources: SourceAvailabilityBadge[];
  searchHref: string;
  matchExplainHref: string;
  enqueue?: AvailabilityEnqueueCandidate;
  syncedAt: string;
}

export interface InventoryAvailabilityResponse {
  series: WantedSeriesAvailability[];
  movies: WantedMovieAvailability[];
  writesEnabled?: boolean;
  summary: {
    wantedSeriesCount: number;
    wantedEpisodeCount: number;
    wantedMovieCount: number;
    availableSeriesCount: number;
    availableMovieCount: number;
    adOrOvOnlyCount: number;
    matchBlockedSeriesCount: number;
    matchBlockedMovieCount: number;
    matchBlockedCount: number;
    cutoffUnmetCount?: number;
    expiringSoonCount: number;
    catalogueItemCount: number;
  };
}

function isAvailableStatus(status: SeriesAvailabilityStatus): boolean {
  return status === "available" || status === "ad_or_ov_only";
}

async function batchLookupCatalogueTerms(
  store: CatalogueStore,
  requests: ReadonlyMap<string, { query: string; limit: number }>
): Promise<Map<string, ApiResultItem[]>> {
  const results = new Map<string, ApiResultItem[]>();
  const entries = [...requests.entries()];
  if (entries.length === 0) return results;

  let cursor = 0;
  const workerCount = Math.min(CATALOGUE_AVAILABILITY_CONCURRENCY, entries.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = cursor++;
        if (index >= entries.length) return;
        const [key, req] = entries[index];
        const rows = await store.search({
          queries: [{ fields: ["topic", "title"], query: req.query }],
          limit: req.limit,
          sortBy: "broadcastAt",
          sortOrder: "desc",
        });
        results.set(key, rows.map(catalogueEntryToApiItem));
      }
    })
  );
  return results;
}

/**
 * Derive per-source availability purely from ArrInventory (Säule 2) × CatalogueStore + YouTube (Säule 3b)
 * × SourceEnrichment (Säule 3a). Never stores or mutates an independent ownership state.
 */
export async function computeInventoryAvailability(options?: {
  store?: CatalogueStore;
  type?: "all" | "series" | "movies";
  availability?: "all" | "available" | "match_blocked" | "not_found";
  cutoffUnmet?: boolean;
  expiringWithinDays?: number;
  buildEnqueue?: BuildAvailabilityEnqueueFn;
  now?: Date;
}): Promise<InventoryAvailabilityResponse> {
  const store = options?.store ?? getCatalogueStore();
  const typeFilter = options?.type ?? "all";
  const availFilter = options?.availability ?? "all";
  const onlyCutoffUnmet = options?.cutoffUnmet === true;
  const buildEnqueue = options?.buildEnqueue;
  const expiringWithinDays =
    typeof options?.expiringWithinDays === "number" &&
    Number.isInteger(options.expiringWithinDays) &&
    options.expiringWithinDays >= 1 &&
    options.expiringWithinDays <= 90
      ? options.expiringWithinDays
      : undefined;
  const nowMs = (options?.now ?? new Date()).getTime();

  const [rawIncludeCutoff, rawSonarrTagFilter, rawRadarrTagFilter] = await Promise.all([
    getSetting("inventory.includeCutoffUnmet").catch(() => null),
    getSetting("integration.sonarr.tagFilter").catch(() => null),
    getSetting("integration.radarr.tagFilter").catch(() => null),
  ]);
  const includeCutoffUnmet = rawIncludeCutoff === "true";
  const sonarrTagFilter = readArrTagFilter(rawSonarrTagFilter);
  const radarrTagFilter = readArrTagFilter(rawRadarrTagFilter);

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
    typeFilter === "movies"
      ? Promise.resolve([])
      : listWantedArrEpisodes({ includeCutoffUnmet, tagFilter: sonarrTagFilter }),
    typeFilter === "series"
      ? Promise.resolve([])
      : listArrMovieSnapshots({
          monitoredOnly: true,
          missingOnly: true,
          includeCutoffUnmet,
          tagFilter: radarrTagFilter,
        }),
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
    { title: string; aliases: string[]; syncedAt: Date; episodes: WantedEpisodeInput[] }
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
      runtimeMinutes: episode.runtimeMinutes,
      cutoffUnmet: episode.cutoffUnmet === true && episode.hasFile,
      currentQuality: episode.currentQuality ?? null,
    });
  }

  const batchedContext = await loadBatchedSeriesAvailabilityContext(
    [...seriesGroups.keys()],
    sonarrTolerance
  );

  // Deduplicate catalogue search terms across all series and movies before issuing bounded parallel lookups.
  const seriesTermsById = new Map<number, string[]>();
  const movieTermsById = new Map<number, string[]>();
  const uniqueTermRequests = new Map<string, { query: string; limit: number }>();

  const registerTerm = (term: string, limit: number): string => {
    const key = term.normalize("NFC").trim().toLocaleLowerCase("de-DE");
    const existing = uniqueTermRequests.get(key);
    if (!existing || existing.limit < limit) {
      uniqueTermRequests.set(key, { query: term, limit });
    }
    return key;
  };

  for (const [tvdbId, group] of seriesGroups) {
    const extraAliases = batchedContext.extraAliasesBySeries.get(tvdbId) ?? [];
    const ruleTopics = batchedContext.ruleTopicsBySeries.get(tvdbId) ?? [];
    const terms = buildSeriesAvailabilitySearchTerms(
      group.title,
      group.aliases,
      extraAliases,
      ruleTopics
    );
    seriesTermsById.set(tvdbId, terms);
    if (catalogueStatus.itemCount > 0) {
      for (const term of terms) registerTerm(term, 30);
    }
  }

  for (const movie of wantedMovies) {
    // Spare unreleased Radarr movies from catalogue lookups.
    if (movie.isAvailable === false) {
      movieTermsById.set(movie.tmdbId, []);
      continue;
    }
    const terms = buildMovieAvailabilitySearchTerms(
      movie.title,
      movie.originalTitle,
      movie.aliases
    );
    movieTermsById.set(movie.tmdbId, terms);
    if (catalogueStatus.itemCount > 0) {
      for (const term of terms) registerTerm(term, 20);
    }
  }

  const catalogueResultsByTerm =
    catalogueStatus.itemCount > 0
      ? await batchLookupCatalogueTerms(store, uniqueTermRequests)
      : new Map<string, ApiResultItem[]>();

  const seriesCandidates = new Map<number, ApiResultItem[]>();
  const movieCandidates = new Map<number, ApiResultItem[]>();
  const allUrls: string[] = [];

  for (const [tvdbId] of seriesGroups) {
    const terms = seriesTermsById.get(tvdbId) ?? [];
    const items: ApiResultItem[] = [];
    for (const term of terms) {
      const key = term.normalize("NFC").trim().toLocaleLowerCase("de-DE");
      const matched = catalogueResultsByTerm.get(key);
      if (matched) items.push(...matched);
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
    const terms = movieTermsById.get(movie.tmdbId) ?? [];
    const items: ApiResultItem[] = [];
    for (const term of terms) {
      const key = term.normalize("NFC").trim().toLocaleLowerCase("de-DE");
      const matched = catalogueResultsByTerm.get(key);
      if (matched) items.push(...matched);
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
      seasonConsistentRuntimes: batchedContext.seasonRuntimesBySeries.get(tvdbId),
      minDurationSeconds: minDuration,
      tolerancePercent: sonarrTolerance,
    };
    const episodes = computeSeriesEpisodeAvailability(
      tvdbId,
      group.episodes,
      candidates,
      buildBadges,
      matchContext,
      buildEnqueue
    );
    const seriesSummary = deriveSeriesAvailabilitySummary(episodes, candidates, buildBadges);
    const firstSuggestion = candidates.find((c) => c.topic.trim().length > 0);
    const seriesCutoffCount = episodes.filter((ep) => ep.cutoffUnmet === true).length;
    allSeriesResults.push({
      kind: "series",
      tvdbId,
      title: group.title,
      missingEpisodeCount: group.episodes.length,
      sampleEpisodes: group.episodes.slice(-5),
      episodes,
      status: seriesSummary.status,
      ...(seriesSummary.blockReason ? { blockReason: seriesSummary.blockReason } : {}),
      ...(seriesCutoffCount > 0 ? { cutoffUnmetCount: seriesCutoffCount } : {}),
      ...(firstSuggestion?.topic ? { suggestedTopic: firstSuggestion.topic } : {}),
      ...(firstSuggestion?.channel ? { suggestedChannel: firstSuggestion.channel } : {}),
      earliestAvailableUntil: seriesSummary.earliestAvailableUntil,
      sources: seriesSummary.sources,
      searchHref: `/search?type=series&q=${encodeURIComponent(group.title)}`,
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
    const enqueue =
      evaluated.bestItem && buildEnqueue
        ? (buildEnqueue(evaluated.bestItem) ?? undefined)
        : undefined;
    allMovieResults.push({
      kind: "movie",
      tmdbId: movie.tmdbId,
      imdbId: movie.imdbId,
      title: movie.title,
      year: movie.year,
      ...(movie.isAvailable === false ? { isAvailable: false } : {}),
      ...(movie.cutoffUnmet && movie.hasFile ? { cutoffUnmet: true } : {}),
      ...(movie.currentQuality ? { currentQuality: movie.currentQuality } : {}),
      status: evaluated.status,
      ...(evaluated.blockReason ? { blockReason: evaluated.blockReason } : {}),
      earliestAvailableUntil: evaluated.earliestAvailableUntil,
      sources: evaluated.sources,
      searchHref: `/search?type=movies&q=${encodeURIComponent(movie.title)}`,
      matchExplainHref: buildMatchExplainHref({ kind: "movie", tmdbId: movie.tmdbId }),
      ...(enqueue ? { enqueue } : {}),
      syncedAt: movie.syncedAt.toISOString(),
    });
  }

  const matchesFilter = (
    status: SeriesAvailabilityStatus,
    earliest: string | null,
    hasCutoffUnmet: boolean
  ) => {
    if (onlyCutoffUnmet && !hasCutoffUnmet) return false;
    if (expiringWithinDays !== undefined && !isWithinDays(earliest, nowMs, expiringWithinDays)) {
      return false;
    }
    if (availFilter === "all") return true;
    if (availFilter === "available") return isAvailableStatus(status);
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
        isAvailableStatus(s.status) &&
        isWithinDays(s.earliestAvailableUntil, nowMs, EXPIRING_SOON_DAYS)
    ).length +
    allMovieResults.filter(
      (m) =>
        isAvailableStatus(m.status) &&
        isWithinDays(m.earliestAvailableUntil, nowMs, EXPIRING_SOON_DAYS)
    ).length;

  const availableSeriesCount = allSeriesResults.filter((s) => isAvailableStatus(s.status)).length;
  const availableMovieCount = allMovieResults.filter((m) => isAvailableStatus(m.status)).length;
  const adOrOvOnlyCount =
    allSeriesResults.filter((s) => s.status === "ad_or_ov_only").length +
    allMovieResults.filter((m) => m.status === "ad_or_ov_only").length;
  const matchBlockedSeriesCount = allSeriesResults.filter(
    (s) => s.status === "match_blocked"
  ).length;
  const matchBlockedMovieCount = allMovieResults.filter((m) => m.status === "match_blocked").length;
  const cutoffUnmetCount =
    allSeriesResults.filter((s) => (s.cutoffUnmetCount ?? 0) > 0).length +
    allMovieResults.filter((m) => m.cutoffUnmet === true).length;

  return {
    series: sortByExpiryAsc(
      allSeriesResults.filter((item) =>
        matchesFilter(item.status, item.earliestAvailableUntil, (item.cutoffUnmetCount ?? 0) > 0)
      )
    ),
    movies: sortByExpiryAsc(
      allMovieResults.filter((item) =>
        matchesFilter(item.status, item.earliestAvailableUntil, item.cutoffUnmet === true)
      )
    ),
    summary: {
      wantedSeriesCount: allSeriesResults.length,
      wantedEpisodeCount: wantedEpisodes.length,
      wantedMovieCount: allMovieResults.length,
      availableSeriesCount,
      availableMovieCount,
      adOrOvOnlyCount,
      matchBlockedSeriesCount,
      matchBlockedMovieCount,
      matchBlockedCount: matchBlockedSeriesCount + matchBlockedMovieCount,
      cutoffUnmetCount,
      expiringSoonCount,
      catalogueItemCount: catalogueStatus.itemCount,
    },
  };
}
