import { prisma } from "@/lib/db";
import { getConfiguredLanguagePolicy, getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { getCatalogueStore } from "@/catalogue/store";
import { catalogueEntryToApiItem, type CatalogueStore } from "@/catalogue/types";
import { getStoredEnrichments } from "@/sources/enrichment-store";
import { hydrateMultiSlotItemFromStore, primaryItemUrl } from "@/sources/enrichment-renditions";
import {
  missingExplainResult,
  parseJsonStringArray,
  type MatchExplainEnqueueBuilder,
  type MatchExplainRequest,
  type MatchExplainResult,
  type StoredEnrichmentLike,
} from "./explain-common";
import { explainMovie } from "./explain-movie";
import { buildSeriesExplainSearchTerms, explainSeries, loadReadOnlySeries } from "./explain-series";
import type { ApiResultItem, TmdbMovieData } from "@/types";

export type {
  MatchExplainCandidate,
  MatchExplainEnqueueBuilder,
  MatchExplainEnqueueCandidate,
  MatchExplainRequest,
  MatchExplainResult,
} from "./explain-common";

async function fetchHydratedCatalogueCandidates(
  store: CatalogueStore,
  searchTerms: readonly string[],
  maxTerms: number
): Promise<{
  items: ApiResultItem[];
  enrichmentByItem: Map<ApiResultItem, StoredEnrichmentLike>;
}> {
  const rawItems: ApiResultItem[] = [];
  for (const term of searchTerms.slice(0, maxTerms)) {
    const entries = await store.search({
      queries: [{ fields: ["topic", "title"], query: term }],
      limit: 50,
      sortBy: "broadcastAt",
      sortOrder: "desc",
    });
    for (const entry of entries) rawItems.push(catalogueEntryToApiItem(entry));
  }
  const deduped = [...new Map(rawItems.map((item) => [primaryItemUrl(item), item])).values()];
  const allUrls = [
    ...new Set(
      deduped.flatMap((item) =>
        [item.url_video_hd, item.url_video, item.url_video_low, item.url_website].filter(Boolean)
      )
    ),
  ];
  const enrichmentMap = await getStoredEnrichments(allUrls);
  const enrichmentByItem = new Map<ApiResultItem, StoredEnrichmentLike>();
  const items = deduped.map((raw) => {
    const { hydrated, stored } = hydrateMultiSlotItemFromStore(raw, enrichmentMap);
    if (stored) enrichmentByItem.set(hydrated, stored);
    return hydrated;
  });
  return { items, enrichmentByItem };
}

async function loadReadOnlyMovie(tmdbId: number): Promise<{
  source: "arr_inventory" | "metadata_cache" | "missing";
  movie: TmdbMovieData | null;
  aliases: string[];
}> {
  const [arrMovie, tmdbMovie] = await Promise.all([
    prisma.arrMovie.findUnique({ where: { tmdbId } }),
    prisma.tmdbMovie.findUnique({ where: { tmdbId } }),
  ]);

  if (arrMovie) {
    const aliases = parseJsonStringArray(arrMovie.aliasesJson);
    return {
      source: "arr_inventory",
      aliases,
      movie: {
        tmdbId,
        imdbId: arrMovie.imdbId ?? null,
        title: arrMovie.originalTitle || arrMovie.title,
        germanTitle: arrMovie.title,
        releaseDate: arrMovie.year ? `${arrMovie.year}-01-01` : null,
        productionYear: arrMovie.year ?? null,
        runtime: arrMovie.runtimeMinutes ?? null,
        aliases,
      },
    };
  }

  if (tmdbMovie) {
    const aliases = parseJsonStringArray(tmdbMovie.aliasesJson);
    return {
      source: "metadata_cache",
      aliases,
      movie: {
        tmdbId,
        imdbId: tmdbMovie.imdbId ?? null,
        title: tmdbMovie.title,
        germanTitle: tmdbMovie.germanTitle || tmdbMovie.title,
        releaseDate: tmdbMovie.productionYear ? `${tmdbMovie.productionYear}-01-01` : null,
        productionYear: tmdbMovie.productionYear ?? null,
        runtime: tmdbMovie.runtimeMinutes ?? null,
        aliases,
      },
    };
  }

  return { source: "missing", movie: null, aliases: [] };
}

/**
 * Strictly zero-write, zero-grab dry-run diagnostic explaining every stage of
 * Pingufunk's linear matching pipeline for a TVDB series or TMDB movie.
 * Safe to invoke even under `PINGUFUNK_WRITES_ENABLED=0`.
 */
export async function explainMatch(
  query: MatchExplainRequest,
  options?: { store?: CatalogueStore; buildEnqueue?: MatchExplainEnqueueBuilder }
): Promise<MatchExplainResult> {
  const store = options?.store ?? getCatalogueStore();
  const [
    languagePolicy,
    minDurationSeconds,
    movieToleranceRaw,
    movieYearTolRaw,
    sonarrTolRaw,
    strategyRaw,
    thresholdRaw,
  ] = await Promise.all([
    getConfiguredLanguagePolicy(),
    getMinDurationSeconds(),
    getSetting("matching.movie.tolerancePercent"),
    getSetting("matching.movie.yearTolerance"),
    getSetting("matching.sonarr.tolerancePercent"),
    getSetting("matching.strategy"),
    getSetting("matching.threshold"),
  ]);

  const movieTolerance = Number(
    configuredSetting("matching.movie.tolerancePercent", movieToleranceRaw)
  );
  const movieYearTolerance = Number(
    configuredSetting("matching.movie.yearTolerance", movieYearTolRaw)
  );
  const sonarrTolerance = Number(
    configuredSetting("matching.sonarr.tolerancePercent", sonarrTolRaw)
  );
  const matchingStrategy = configuredSetting("matching.strategy", strategyRaw) as
    "fuzzy" | "strict";
  const matchingThreshold = Number(configuredSetting("matching.threshold", thresholdRaw));

  if (query.kind === "series") {
    const loaded = await loadReadOnlySeries(query.tvdbId);
    if (!loaded.show) return missingExplainResult(query);

    const { ruleTopics, searchTerms } = await buildSeriesExplainSearchTerms(
      loaded.show,
      loaded.aliases
    );
    const { items, enrichmentByItem } = await fetchHydratedCatalogueCandidates(
      store,
      searchTerms,
      6
    );
    const candidates = explainSeries(items, loaded.show, {
      season: query.season,
      episode: query.episode,
      minDurationSeconds,
      sonarrTolerance,
      matchingStrategy,
      matchingThreshold,
      languagePolicy,
      enrichmentByItem,
      ruleTopics,
      buildEnqueue: options?.buildEnqueue,
    });

    return {
      query,
      target: {
        found: true,
        source: loaded.source,
        title: loaded.show.germanName ?? loaded.show.name,
        year: null,
        runtimeMinutes: loaded.averageRuntimeMinutes,
        aliases: loaded.aliases,
      },
      catalogueCount: items.length,
      matchedCount: candidates.filter((c) => c.verdict === "matched").length,
      rejectedCount: candidates.filter((c) => c.verdict === "rejected").length,
      candidates,
    };
  }

  // Movie path — delegates evaluation to pure `explainMovie` so live search and debugger share one owner.
  const loaded = await loadReadOnlyMovie(query.tmdbId);
  if (!loaded.movie) return missingExplainResult(query);

  const searchTerms = [
    ...new Set(
      [loaded.movie.germanTitle, loaded.movie.title, ...loaded.aliases].filter((t): t is string =>
        Boolean(t && t.trim())
      )
    ),
  ];
  const { items, enrichmentByItem } = await fetchHydratedCatalogueCandidates(store, searchTerms, 3);
  const candidates = await explainMovie(items, loaded.movie, {
    minDurationSeconds,
    movieTolerance,
    movieYearTolerance,
    languagePolicy,
    enrichmentByItem,
    buildEnqueue: options?.buildEnqueue,
  });

  return {
    query,
    target: {
      found: true,
      source: loaded.source,
      title: loaded.movie.germanTitle || loaded.movie.title,
      year: loaded.movie.productionYear ?? null,
      runtimeMinutes: loaded.movie.runtime,
      aliases: loaded.aliases,
    },
    catalogueCount: items.length,
    matchedCount: candidates.filter((c) => c.verdict === "matched").length,
    rejectedCount: candidates.filter((c) => c.verdict === "rejected").length,
    candidates,
  };
}
