import { LRUCache } from "lru-cache";
import { cacheContextEpoch, registerSearchSnapshotClearHook } from "@/lib/cache";
import { createProcessSingleton } from "@/lib/process-singleton";
import { onCatalogueSynced } from "@/catalogue/sync";
import { onInventorySynced } from "@/inventory/sync";
import { getConfiguredLanguagePolicy, getMinDurationSeconds } from "@/lib/settings";
import { logger } from "@/lib/logger";
import { queryContent } from "@/orchestration/content-search";
import { enrichTvCandidates } from "@/sources/registry";
import {
  applyRulesetFilters,
  matchMovieItems,
  matchesGenericSearchContext,
} from "@/matching/pipeline";
import { ensureRulesetsLoaded, getRulesetContext } from "@/matching/rulesets";
import {
  queryTvSearchCandidates,
  resolveArteCatalogueCandidates,
} from "@/orchestration/tv-search-candidates";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import {
  generateGenericRssItems,
  convertItemsToRss,
  serializeRss,
  getEmptyRssResult,
} from "./index";
import { titleSearchTerms } from "@/lib/title-search-terms";
import type { ApiResultItem, NewznabItem, TmdbMovieData, TvSearchContext } from "@/types";
import {
  getQualityPreference,
  dedupeNewznabItems,
  assembleTvReleases,
  assembleMovieReleases,
  assembleGenericMovieReleases,
} from "./mediathek-release";

const QUERY_FIELDS = ["topic", "title"];
const MOVIE_SEARCH_SNAPSHOT_TTL_MS = 60_000;
const MOVIE_SEARCH_SNAPSHOT_MAX_ENTRIES = 32;

interface SearchPageSnapshot {
  epoch: number;
  items: NewznabItem[];
  expiresAt: number;
}

const movieSearchPageSnapshots = createProcessSingleton(
  "protocol.newznab.movieSearchPageSnapshots",
  () => new LRUCache<string, SearchPageSnapshot>({ max: MOVIE_SEARCH_SNAPSHOT_MAX_ENTRIES })
);

/** Invalidate short-lived movie and mixed-search pagination snapshots on state changes. */
export function clearMovieSearchPageSnapshots(): void {
  movieSearchPageSnapshots.clear();
}

onCatalogueSynced(() => clearMovieSearchPageSnapshots());
onInventorySynced(() => clearMovieSearchPageSnapshots());
registerSearchSnapshotClearHook(clearMovieSearchPageSnapshots);

function getMovieSearchSnapshot(key: string, offset: number): NewznabItem[] | null {
  if (offset <= 0) return null;
  const epoch = cacheContextEpoch();
  const entry = movieSearchPageSnapshots.get(key);
  if (!entry || entry.epoch !== epoch || Date.now() >= entry.expiresAt) {
    movieSearchPageSnapshots.delete(key);
    return null;
  }
  return entry.items;
}

function storeMovieSearchSnapshot(key: string, items: NewznabItem[]): void {
  movieSearchPageSnapshots.set(key, {
    epoch: cacheContextEpoch(),
    items,
    expiresAt: Date.now() + MOVIE_SEARCH_SNAPSHOT_TTL_MS,
  });
}

export async function fetchMixedSearchByQuery(
  query: string,
  limit: number,
  offset: number,
  categoryIds?: readonly string[],
  budget = new HttpRequestBudget(32)
): Promise<string> {
  await ensureRulesetsLoaded(budget);
  const quality = await getQualityPreference();
  const minDuration = await getMinDurationSeconds();
  const trimmedQ = query.trim();
  const snapshotKey = `${cacheContextEpoch()}:mixed:${getRulesetContext()}:${trimmedQ.toLocaleLowerCase("de-DE")}:${quality}:${minDuration}`;
  const cachedItems = getMovieSearchSnapshot(snapshotKey, offset);
  if (cachedItems) {
    return convertItemsToRss(cachedItems, limit, offset, categoryIds);
  }
  const context: TvSearchContext = { query: trimmedQ, tvdbId: null, season: null, episode: null };

  const tvResults = await queryTvSearchCandidates(context, budget);
  if (tvResults === null) throw new Error("Search provider unavailable");
  const resolvedTv = await resolveArteCatalogueCandidates(tvResults, budget);
  if (resolvedTv === null) throw new Error("Search provider unavailable");

  const { matchedEpisodes, unmatchedItems } = await applyRulesetFilters(
    resolvedTv,
    undefined,
    null,
    budget,
    [],
    queryContent
  );
  const tvItems = await assembleTvReleases(matchedEpisodes, budget, quality);
  const genericTvItems = (
    await enrichTvCandidates(
      unmatchedItems.filter((item) => matchesGenericSearchContext(item, context)),
      budget,
      await getConfiguredLanguagePolicy()
    )
  ).flatMap((item) => generateGenericRssItems(item, quality, "tv"));

  const cleanedMovieQuery = trimmedQ.replace(/\s+\d{4}$/, "").trim();
  const moviePages = await Promise.all(
    titleSearchTerms([cleanedMovieQuery]).map((term) =>
      queryContent([{ fields: QUERY_FIELDS, query: term }], 500, {
        requestBudget: budget,
        deferLanguageSelection: true,
      })
    )
  );
  if (moviePages.some((page) => page === null)) {
    throw new Error("Search provider unavailable");
  }
  const movieCandidates = moviePages
    .flatMap((page) => page ?? [])
    .filter((item) => minDuration <= 0 || item.duration >= minDuration);
  const movieItems = await assembleGenericMovieReleases(movieCandidates, budget, quality);

  const combined = dedupeNewznabItems([...tvItems, ...genericTvItems, ...movieItems]);
  storeMovieSearchSnapshot(snapshotKey, combined);
  return convertItemsToRss(combined, limit, offset, categoryIds);
}

/**
 * Search for a movie in the Mediathek by TMDB data
 */
export async function fetchMovieSearchResults(
  movieData: TmdbMovieData,
  limit: number,
  offset: number,
  requestBudget = new HttpRequestBudget(),
  categoryIds?: readonly string[]
): Promise<string> {
  const quality = await getQualityPreference();
  const minDuration = await getMinDurationSeconds();
  const snapshotKey = `${cacheContextEpoch()}:movie-id:${movieData.tmdbId}:${movieData.releaseDate ?? ""}:${quality}:${minDuration}`;
  const cachedItems = getMovieSearchSnapshot(snapshotKey, offset);
  if (cachedItems) {
    return convertItemsToRss(cachedItems, limit, offset, categoryIds);
  }
  logger.info(
    "Mediathek",
    `fetchMovieSearchResults: tmdbId=${movieData.tmdbId}, title="${movieData.title}", germanTitle="${movieData.germanTitle}", runtime=${movieData.runtime} min, quality=${quality}, minDuration=${minDuration}s`
  );

  // Search by German title and original title in parallel
  const searchTerms = titleSearchTerms([
    movieData.germanTitle,
    movieData.title,
    ...(movieData.aliases ?? []),
  ]);

  // Helper function to fetch results for a single search term
  async function fetchForTerm(searchTerm: string): Promise<ApiResultItem[] | null> {
    logger.info("Mediathek", `Searching MediathekView API for movie: "${searchTerm}"`);
    // A broadcaster/topic bearing the film's name must not crowd the bounded
    // source window with unrelated programmes before exact-title matching.
    const results = await queryContent([{ fields: ["title"], query: searchTerm }], 500, {
      requestBudget,
      deferLanguageSelection: true,
    });
    if (results === null) return null;
    logger.info("Mediathek", `API returned ${results.length} results for "${searchTerm}"`);
    return results;
  }

  // Fetch all search terms in parallel
  const resultsPerTerm = await Promise.all(searchTerms.map(fetchForTerm));
  if (resultsPerTerm.some((results) => results === null)) {
    throw new Error("Search provider unavailable");
  }

  // Merge search terms before choosing the best edition and deduplicating media URLs.
  const collectedResults: ApiResultItem[] = [];
  for (const results of resultsPerTerm) {
    if (results === null) continue;
    collectedResults.push(...results);
  }
  const allResults = collectedResults;

  if (allResults.length === 0) {
    logger.info("Mediathek", "No results found for movie");
    storeMovieSearchSnapshot(snapshotKey, []);
    const response = serializeRss(getEmptyRssResult(offset));
    return response;
  }

  logger.info("Mediathek", `Total results for movie matching: ${allResults.length}`);

  const filteredResults = allResults;
  logger.info("Mediathek", `Results after filtering: ${filteredResults.length}`);

  if (filteredResults.length === 0) {
    logger.info("Mediathek", "No results after filtering for movie");
    storeMovieSearchSnapshot(snapshotKey, []);
    const response = serializeRss(getEmptyRssResult(offset));
    return response;
  }

  // Match results against movie data
  const matchResults = await matchMovieItems(filteredResults, movieData, minDuration);

  if (matchResults.length === 0) {
    logger.info("Mediathek", "No matches found for movie");
    storeMovieSearchSnapshot(snapshotKey, []);
    const response = serializeRss(getEmptyRssResult(offset));
    return response;
  }

  const newznabItems = dedupeNewznabItems(
    await assembleMovieReleases(matchResults, movieData, requestBudget, quality)
  );
  storeMovieSearchSnapshot(snapshotKey, newznabItems);

  logger.info(
    "Mediathek",
    `Generated ${newznabItems.length} Newznab items for movie (quality: ${quality})`
  );

  const response = convertItemsToRss(newznabItems, limit, offset, categoryIds);
  return response;
}

/**
 * Search for movies in the Mediathek by query string (for Radarr text search)
 * A duration policy limits candidates; it does not prove their genre or identity.
 */
export async function fetchMovieSearchByQuery(
  query: string,
  limit: number,
  offset: number,
  requestBudget = new HttpRequestBudget(),
  categoryIds?: readonly string[]
): Promise<string> {
  const quality = await getQualityPreference();
  const minDuration = await getMinDurationSeconds();

  // Strip trailing year from query (Radarr sends "Movie Title 2018")
  const cleanedQuery = query.replace(/\s+\d{4}$/, "").trim();
  const yearMatch = query.match(/\s+(\d{4})$/);
  const searchYear = yearMatch ? parseInt(yearMatch[1], 10) : null;
  const snapshotKey = `${cacheContextEpoch()}:movie-q:${cleanedQuery.toLocaleLowerCase("de-DE")}:${quality}:${minDuration}`;
  const cachedItems = getMovieSearchSnapshot(snapshotKey, offset);
  if (cachedItems) {
    return convertItemsToRss(cachedItems, limit, offset, categoryIds);
  }

  logger.info(
    "Mediathek",
    `fetchMovieSearchByQuery: query="${query}", cleanedQuery="${cleanedQuery}", year=${searchYear}, quality=${quality}, minDuration=${minDuration}s`
  );

  logger.info("Mediathek", `Searching MediathekView API for movie query: "${cleanedQuery}"`);
  const pages = await Promise.all(
    titleSearchTerms([cleanedQuery]).map((term) =>
      queryContent([{ fields: QUERY_FIELDS, query: term }], 500, {
        requestBudget,
        deferLanguageSelection: true,
      })
    )
  );
  if (pages.some((page) => page === null)) {
    throw new Error("Search provider unavailable");
  }
  const results = pages.flatMap((page) => page ?? []);
  logger.info(
    "Mediathek",
    `API returned ${results.length} results for movie query "${cleanedQuery}"`
  );

  if (results.length === 0) {
    logger.info("Mediathek", "No API response for movie query");
    storeMovieSearchSnapshot(snapshotKey, []);
    const response = serializeRss(getEmptyRssResult(offset));
    return response;
  }

  // Apply only the user-configured minimum duration; both transports are supported.
  const filteredResults = results.filter((item) => {
    if (minDuration > 0 && item.duration < minDuration) return false;
    return true;
  });

  logger.info(
    "Mediathek",
    `Results after movie filtering (min ${minDuration}s): ${filteredResults.length}`
  );

  if (filteredResults.length === 0) {
    logger.info("Mediathek", "No movie results after filtering");
    storeMovieSearchSnapshot(snapshotKey, []);
    const response = serializeRss(getEmptyRssResult(offset));
    return response;
  }

  // The query year and optional metadata describe the search goal, not these
  // source videos. Do not stamp IDs or turn the broadcast timestamp into a year.
  const newznabItems = dedupeNewznabItems(
    await assembleGenericMovieReleases(filteredResults, requestBudget, quality)
  );
  storeMovieSearchSnapshot(snapshotKey, newznabItems);

  logger.info(
    "Mediathek",
    `Generated ${newznabItems.length} Newznab items for movie query (quality: ${quality})`
  );

  const response = convertItemsToRss(newznabItems, limit, offset, categoryIds);
  return response;
}
