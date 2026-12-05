import { LRUCache } from "lru-cache";
import { cacheContextEpoch } from "@/lib/cache";
import { onCatalogueSynced } from "@/catalogue/sync";
import { onInventorySynced } from "@/inventory/sync";
import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import {
  getConfiguredLanguagePolicy,
  queryContent,
  queryContentWindow,
  type ContentSearchWindow,
  RSS_SYNC_CANDIDATE_LIMIT,
} from "./content-search";
import { enrichTvCandidates } from "@/sources/registry";
import { getBaseShowForSonarrRss, getShowInfoByTvdbId } from "./shows";
import { getSonarrRssMatches } from "./sonarr-rss";
import {
  matchSonarrEpisodes,
  matchMovieItems,
  movieSourceTitle,
  normalizeMovieTitle,
  applyRulesetFilters,
  getDesiredEpisodes,
  hasEpisodeCoordinates,
  applyDesiredEpisodeFilter,
  matchesUnknownTvCandidate,
  matchesGenericSearchContext,
} from "@/matching/pipeline";
import { SonarrUnavailableError, openSonarrSession } from "./sonarr-provider";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { ensureRulesetsLoaded } from "./rulesets";
import {
  generateGenericRssItems,
  convertItemsToRss,
  serializeRss,
  getEmptyRssResult,
} from "./newznab-xml";
import { recordDecision } from "@/server/decision-diagnostics";
import { describeError, logger } from "@/lib/logger";
import { recordActivity } from "@/server/activity-log";

import { movieSearchTerms } from "./movie-search-terms";
import { tvSearchQueries, verifiedRuleTopics } from "./tv-search-terms";
import { getRadarrMonitoredMovies } from "./radarr-provider";
import {
  arrMovieToTmdbData,
  listArrMovieSnapshots,
  listArrSeriesSnapshots,
} from "@/inventory/store";
import type {
  ApiResultItem,
  TvdbData,
  TmdbMovieData,
  MatchedEpisodeInfo,
  NewznabItem,
  TvSearchContext,
} from "@/types";
import { queryTvSearchCandidates, resolveArteCatalogueCandidates } from "./tv-search-candidates";
import {
  getQualityPreference,
  isHlsEnabled,
  dedupeNewznabItems,
  assembleTvReleases,
  assembleMovieReleases,
  assembleRecentMovieReleases,
  assembleGenericMovieReleases,
} from "./mediathek-release";

const QUERY_FIELDS = ["topic", "title"];
const TV_SEARCH_CANDIDATE_LIMIT = 1500;
const RSS_SNAPSHOT_TTL_MS = 60_000;
const RSS_SNAPSHOT_MAX_ENTRIES = 16;

interface RssPageSnapshot {
  epoch: number;
  items: NewznabItem[];
  expiresAt: number;
}

const rssPageSnapshots = new LRUCache<string, RssPageSnapshot>({ max: RSS_SNAPSHOT_MAX_ENTRIES });

/** Invalidate short-lived RSS pagination snapshots (called on settings, catalogue or inventory changes). */
export function clearRssPageSnapshots(): void {
  rssPageSnapshots.clear();
}

onCatalogueSynced(() => clearRssPageSnapshots());
onInventorySynced(() => clearRssPageSnapshots());

function getRssSnapshot(mode: "tv" | "movie" | "mixed", offset: number): NewznabItem[] | null {
  // Always compute fresh items on page 0 so each new RSS poll reflects current state;
  // serve offset > 0 from the 60 s snapshot for page-stable pagination without recomputation.
  if (offset <= 0) return null;
  const epoch = cacheContextEpoch();
  const entry = rssPageSnapshots.get(`${epoch}:${mode}`);
  if (!entry || entry.epoch !== epoch || Date.now() >= entry.expiresAt) {
    rssPageSnapshots.delete(`${epoch}:${mode}`);
    return null;
  }
  return entry.items;
}

function storeRssSnapshot(mode: "tv" | "movie" | "mixed", items: NewznabItem[]): void {
  const epoch = cacheContextEpoch();
  rssPageSnapshots.set(`${epoch}:${mode}`, {
    epoch,
    items,
    expiresAt: Date.now() + RSS_SNAPSHOT_TTL_MS,
  });
}

/** One bounded retrieval owner for native indexer searches and manual review. */
export async function queryTvSourceCandidates(
  tvdbData: TvdbData,
  context: TvSearchContext,
  requestBudget: HttpRequestBudget,
  reportCoverage?: (coverage: ContentSearchWindow["coverage"]) => void
): Promise<ApiResultItem[] | null> {
  await ensureRulesetsLoaded(requestBudget);
  const desiredEpisodes = getDesiredEpisodes(tvdbData, context);
  const searchQuery = context.query || tvdbData.germanName || tvdbData.name;
  const searchQueries = tvSearchQueries(
    tvdbData,
    searchQuery,
    desiredEpisodes?.length === 1 ? desiredEpisodes[0].name : undefined
  );
  const windows = await Promise.all(
    searchQueries.map((query) =>
      (async () => {
        const options = {
          arteSeries: tvdbData,
          deferLanguageSelection: true,
          requestBudget,
        };
        if (!reportCoverage) return queryContent([query], TV_SEARCH_CANDIDATE_LIMIT, options);
        const window = await queryContentWindow([query], TV_SEARCH_CANDIDATE_LIMIT, options);
        reportCoverage(window.coverage);
        // Review is fail-closed just like the native indexer; reporting does not
        // turn an incomplete source window into a complete candidate set.
        return (window.coverage.baseComplete ?? window.coverage.complete) ? window.items : null;
      })()
    )
  );
  const results = windows.some((window) => window === null)
    ? null
    : [
        ...new Map(
          windows.flatMap((window) => window ?? []).map((item) => [JSON.stringify(item), item])
        ).values(),
      ];

  return results;
}

export async function fetchSearchResultsById(
  tvdbData: TvdbData,
  searchContext: TvSearchContext,
  limit: number,
  offset: number,
  requestBudget = new HttpRequestBudget(32),
  categoryIds?: readonly string[]
): Promise<string> {
  const context: TvSearchContext = {
    ...searchContext,
    query: searchContext.query?.trim() || null,
    tvdbId: searchContext.tvdbId ?? tvdbData.id,
  };
  if (context.tvdbId !== tvdbData.id) return serializeRss(getEmptyRssResult(offset));

  const quality = await getQualityPreference();
  const minDuration = await getMinDurationSeconds();
  const hlsEnabled = await isHlsEnabled();
  const searchQuery = context.query || tvdbData.germanName || tvdbData.name;
  console.log(
    `[Mediathek] fetchSearchResultsById: tvdbId=${tvdbData.id}, name="${tvdbData.name}", germanName="${tvdbData.germanName}", season=${context.season}, episode=${context.episode}, quality=${quality}, minDuration=${minDuration}`
  );

  await ensureRulesetsLoaded(requestBudget);

  const desiredEpisodes = getDesiredEpisodes(tvdbData, context);
  console.log(`[Mediathek] Desired episodes: ${desiredEpisodes?.length ?? 0}`);
  if (hasEpisodeCoordinates(context) && desiredEpisodes?.length === 0) {
    if (tvdbData.sonarrUnavailable) throw new SonarrUnavailableError();
    console.log(
      `[Mediathek] No desired episodes found for season=${context.season}, episode=${context.episode}, returning empty`
    );
    const response = serializeRss(getEmptyRssResult(offset));
    return response;
  }

  console.log(`[Mediathek] Searching MediathekView API with query: "${searchQuery}"`);
  const results = await queryTvSourceCandidates(tvdbData, context, requestBudget);
  if (results === null) throw new Error("Search provider unavailable");
  if (results.length === 0) {
    return serializeRss(getEmptyRssResult(offset));
  }

  console.log(`[Mediathek] API returned ${results.length} results`);
  if (results.length > 0) {
    const uniqueTopics = [...new Set(results.map((r) => r.topic))];
    console.log(
      `[Mediathek] Unique topics in results: ${uniqueTopics.slice(0, 10).join(", ")}${uniqueTopics.length > 10 ? ` ... (${uniqueTopics.length} total)` : ""}`
    );
  }

  const { matchedEpisodes, unmatchedItems } = await applyRulesetFilters(
    results,
    tvdbData,
    hlsEnabled,
    context.tvdbId,
    requestBudget
  );
  console.log(`[Mediathek] Matched episodes after ruleset filtering: ${matchedEpisodes.length}`);

  const tolerance = Number(
    configuredSetting(
      "matching.sonarr.tolerancePercent",
      await getSetting("matching.sonarr.tolerancePercent")
    )
  );
  const supplementalMatches = matchSonarrEpisodes(
    tvdbData,
    results,
    minDuration,
    tolerance,
    await getConfiguredLanguagePolicy(),
    hlsEnabled,
    true,
    verifiedRuleTopics(tvdbData)
  );
  const matchedDesiredEpisodes = applyDesiredEpisodeFilter(
    [...matchedEpisodes, ...supplementalMatches],
    tvdbData,
    context
  );
  console.log(`[Mediathek] Matched desired episodes: ${matchedDesiredEpisodes.length}`);

  const newznabItems = await assembleTvReleases(
    matchedDesiredEpisodes,
    requestBudget,
    quality,
    hlsEnabled
  );
  // The Sonarr matcher clones rows while removing ineligible URLs. Compare
  // source metadata, not object references or its sanitized rendition list.
  const supplementalSourceKey = (item: ApiResultItem) =>
    JSON.stringify({ ...item, url_video: "", url_video_low: "", url_video_hd: "" });
  const supplementalSources = new Set(
    supplementalMatches.map(({ item }) => supplementalSourceKey(item))
  );
  const sourceCandidates = (
    await enrichTvCandidates(
      unmatchedItems.filter(
        (item) =>
          !supplementalSources.has(supplementalSourceKey(item)) &&
          matchesUnknownTvCandidate(item, context, tvdbData)
      ),
      requestBudget,
      await getConfiguredLanguagePolicy(),
      quality,
      hlsEnabled
    )
  ).flatMap((item) => generateGenericRssItems(item, quality, hlsEnabled, "tv"));
  console.log(`[Mediathek] Generated ${newznabItems.length} Newznab items (quality: ${quality})`);

  const response = convertItemsToRss(
    dedupeNewznabItems([...newznabItems, ...sourceCandidates]),
    limit,
    offset,
    categoryIds
  );

  return response;
}

export async function fetchSearchResultsByString(
  searchContext: TvSearchContext,
  limit: number,
  offset: number,
  budget = new HttpRequestBudget(32),
  categoryIds?: readonly string[]
): Promise<string> {
  const context: TvSearchContext = {
    ...searchContext,
    query: searchContext.query?.trim() || null,
  };
  const trimmedQ = context.query;
  // Title forwarding without an ID must reach the same verified episode owner.
  if (trimmedQ && context.tvdbId === null) {
    const normalize = (value: string) =>
      value
        .normalize("NFC")
        .toLocaleLowerCase("de-DE")
        .replace(/[.\s]+/g, " ")
        .trim();
    const snapshotSeries = await listArrSeriesSnapshots();
    let inventory: Array<{ tvdbId: number; title: string; aliases?: string[] }> | null =
      snapshotSeries.length > 0
        ? snapshotSeries.map((s) => ({ tvdbId: s.tvdbId, title: s.title, aliases: s.aliases }))
        : null;
    if (!inventory) {
      const session = await openSonarrSession();
      if (session) inventory = await session.inventory(budget);
    }
    if (inventory) {
      const owners = inventory.filter((series) =>
        [series.title, ...(series.aliases ?? [])].some(
          (name) => normalize(name) === normalize(trimmedQ)
        )
      );
      if (owners.length === 1) {
        const show = await getShowInfoByTvdbId(owners[0].tvdbId, budget);
        if (!show || show.sonarrUnavailable) throw new SonarrUnavailableError();
        return fetchSearchResultsById(
          show,
          { ...context, tvdbId: show.id },
          limit,
          offset,
          budget,
          categoryIds
        );
      }
      if (owners.length > 1) return serializeRss(getEmptyRssResult(offset));
    }
  }
  await ensureRulesetsLoaded(budget);
  const quality = await getQualityPreference();
  const hlsEnabled = await isHlsEnabled();

  let results = await queryTvSearchCandidates(context, budget);
  if (results === null) {
    throw new Error("Search provider unavailable");
  }

  results = await resolveArteCatalogueCandidates(results, budget);
  if (results === null) throw new Error("Search provider unavailable");
  const { matchedEpisodes, unmatchedItems } = await applyRulesetFilters(
    results,
    undefined,
    hlsEnabled,
    context.tvdbId,
    budget
  );
  const matchedDesiredEpisodes = applyDesiredEpisodeFilter(matchedEpisodes, null, context);
  const newznabItems = await assembleTvReleases(
    matchedDesiredEpisodes,
    budget,
    quality,
    hlsEnabled
  );

  // Coordinate-only candidates may span unrelated shows, so publish only items
  // tied to a ruleset unless the caller also supplied a text query.
  const hasTextQuery = !!trimmedQ;
  const enrichedCandidates = hasTextQuery
    ? await enrichTvCandidates(
        unmatchedItems.filter(
          (item) =>
            matchesGenericSearchContext(item, context) ||
            ((hasEpisodeCoordinates(context) || context.tvdbId !== null) &&
              matchesUnknownTvCandidate(item, context))
        ),
        budget,
        await getConfiguredLanguagePolicy(),
        quality,
        hlsEnabled
      )
    : [];
  const genericItems: NewznabItem[] = hasTextQuery
    ? enrichedCandidates
        .filter((item) => matchesGenericSearchContext(item, context))
        .flatMap((item) => generateGenericRssItems(item, quality, hlsEnabled))
    : [];
  const unknownCandidates =
    hasTextQuery && (hasEpisodeCoordinates(context) || context.tvdbId !== null)
      ? enrichedCandidates
          .filter((item) => matchesUnknownTvCandidate(item, context))
          .flatMap((item) => generateGenericRssItems(item, quality, hlsEnabled, "tv"))
      : [];

  const allItems = dedupeNewznabItems([...newznabItems, ...genericItems, ...unknownCandidates]);
  const response = convertItemsToRss(allItems, limit, offset, categoryIds);

  return response;
}

async function computeTvRssItems(budget: HttpRequestBudget): Promise<NewznabItem[]> {
  await ensureRulesetsLoaded(budget);
  const quality = await getQualityPreference();
  const hlsEnabled = await isHlsEnabled();
  // Ordinary RSS always reads fresh catalogue rows.
  let supplementalMatches: MatchedEpisodeInfo[] = [];
  try {
    supplementalMatches = await getSonarrRssMatches(getBaseShowForSonarrRss, budget);
  } catch (error) {
    supplementalMatches = [];
    logger.warn("Mediathek", "Optional Sonarr RSS enrichment failed; continuing with catalogue", {
      provider: "sonarr",
      ...describeError(error),
    });
    recordActivity({
      category: "search",
      type: "rss.partial",
      target: "sonarr",
      outcome: "partial",
      errorCode: "sonarr_unavailable",
    });
    recordDecision("catalogue", "source_failed", "unavailable");
  }

  // total below counts verified matches in this bounded source window only.
  let results = await queryContent([], RSS_SYNC_CANDIDATE_LIMIT, {
    requestBudget: budget,
    deferLanguageSelection: true,
  });
  if (results === null) {
    throw new Error("Search provider unavailable");
  }

  results = await resolveArteCatalogueCandidates(results, budget);
  if (results === null) throw new Error("Search provider unavailable");
  const { matchedEpisodes } = await applyRulesetFilters(
    results,
    undefined,
    hlsEnabled,
    null,
    budget
  );
  // Partial optional Sonarr outage never converts a healthy catalogue RSS into HTTP 503.
  const newznabItems = await assembleTvReleases(
    [...matchedEpisodes, ...supplementalMatches],
    budget,
    quality,
    hlsEnabled,
    false
  );
  return dedupeNewznabItems(newznabItems).sort(
    (a, b) =>
      Date.parse(b.pubDate) - Date.parse(a.pubDate) || a.guid.value.localeCompare(b.guid.value)
  );
}

export async function fetchSearchResultsForRssSync(
  limit: number,
  offset: number,
  categoryIds?: readonly string[]
): Promise<string> {
  const cached = getRssSnapshot("tv", offset);
  if (cached) return convertItemsToRss(cached, limit, offset, categoryIds);
  const items = await computeTvRssItems(new HttpRequestBudget());
  storeRssSnapshot("tv", items);
  return convertItemsToRss(items, limit, offset, categoryIds);
}

// ============== MOVIE SEARCH FUNCTIONS ==============

async function computeMovieRssItems(budget: HttpRequestBudget): Promise<NewznabItem[]> {
  const epoch = cacheContextEpoch();
  // Prefer persistent read-only ArrMovie snapshot when populated (zero live Radarr API calls).
  const allSnapshotMovies = await listArrMovieSnapshots();
  const movies =
    allSnapshotMovies.length > 0
      ? allSnapshotMovies
          .filter((movie) => movie.monitored && !movie.hasFile)
          .map(arrMovieToTmdbData)
      : await getRadarrMonitoredMovies(budget);
  if (movies.length === 0) return [];
  const quality = await getQualityPreference();
  const minimum = await getMinDurationSeconds();
  const hlsEnabled = await isHlsEnabled();
  const fetched = await queryContent([], RSS_SYNC_CANDIDATE_LIMIT, {
    requestBudget: budget,
    deferLanguageSelection: true,
  });
  if (fetched === null) throw new Error("Search provider unavailable");
  const eligible = fetched;
  // Recent publishes exact source-title/alias candidates only. Index them once
  // instead of parsing every source again for every film in a large library.
  const byTitle = new Map<string, ApiResultItem[]>();
  for (const item of eligible) {
    const title = normalizeMovieTitle(movieSourceTitle(item.title).title);
    const bucket = byTitle.get(title);
    if (bucket) bucket.push(item);
    else byTitle.set(title, [item]);
  }
  const matches: {
    match: Awaited<ReturnType<typeof matchMovieItems>>[number];
    movie: TmdbMovieData;
  }[] = [];
  for (const movie of movies) {
    if (Date.now() >= budget.deadlineAt || epoch !== cacheContextEpoch())
      throw new Error("Search provider unavailable");
    const candidates = new Set(
      [movie.title, movie.germanTitle, ...(movie.aliases ?? [])].flatMap(
        (title) => byTitle.get(normalizeMovieTitle(title)) ?? []
      )
    );
    if (candidates.size === 0) continue;
    // RSS has no search target available to the consumer. Do not turn broad
    // partial-title ranking into automatic recent-release announcements.
    matches.push(
      ...(await matchMovieItems([...candidates], movie, minimum, hlsEnabled))
        .filter(({ titleMatch }) => titleMatch === "exact")
        .map((match) => ({ match, movie }))
    );
  }
  const items = await assembleRecentMovieReleases(matches, budget, quality, hlsEnabled);
  if (Date.now() >= budget.deadlineAt || epoch !== cacheContextEpoch())
    throw new Error("Search provider unavailable");
  return items;
}

/**
 * Recent film candidates need actual film goals. Without optional Radarr context
 * an empty feed is honest; broadcasting all unrelated long videos is not.
 */
export async function fetchMovieSearchForRssSync(
  limit: number,
  offset: number,
  budget = new HttpRequestBudget(),
  categoryIds?: readonly string[]
): Promise<string> {
  const cached = getRssSnapshot("movie", offset);
  if (cached) return convertItemsToRss(cached, limit, offset, categoryIds);
  const items = await computeMovieRssItems(budget);
  storeRssSnapshot("movie", items);
  return items.length === 0
    ? serializeRss(getEmptyRssResult(offset))
    : convertItemsToRss(items, limit, offset, categoryIds);
}

/**
 * Combined Movie + TV RSS sync for mixed-category requests (e.g. Prowlarr `cat=2000,5000`).
 */
export async function fetchMixedSearchForRssSync(
  limit: number,
  offset: number,
  categoryIds?: readonly string[]
): Promise<string> {
  const cached = getRssSnapshot("mixed", offset);
  if (cached) return convertItemsToRss(cached, limit, offset, categoryIds);
  const budget = new HttpRequestBudget();
  const [tvResult, movieResult] = await Promise.allSettled([
    computeTvRssItems(budget),
    computeMovieRssItems(budget),
  ]);
  if (tvResult.status === "rejected" && movieResult.status === "rejected") {
    throw tvResult.reason;
  }
  const tvItems = tvResult.status === "fulfilled" ? tvResult.value : [];
  const movieItems = movieResult.status === "fulfilled" ? movieResult.value : [];
  const combined = dedupeNewznabItems([...tvItems, ...movieItems]).sort(
    (a, b) =>
      Date.parse(b.pubDate) - Date.parse(a.pubDate) || a.guid.value.localeCompare(b.guid.value)
  );
  storeRssSnapshot("mixed", combined);
  return convertItemsToRss(combined, limit, offset, categoryIds);
}

/**
 * Combined Movie + TV text search for mixed-category queries (e.g. Prowlarr `t=search&cat=2000,5000&q=...`).
 */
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
  const hlsEnabled = await isHlsEnabled();
  const trimmedQ = query.trim();
  const context: TvSearchContext = { query: trimmedQ, tvdbId: null, season: null, episode: null };

  const tvResults = await queryTvSearchCandidates(context, budget);
  if (tvResults === null) throw new Error("Search provider unavailable");
  const resolvedTv = await resolveArteCatalogueCandidates(tvResults, budget);
  if (resolvedTv === null) throw new Error("Search provider unavailable");

  const { matchedEpisodes, unmatchedItems } = await applyRulesetFilters(
    resolvedTv,
    undefined,
    hlsEnabled,
    null,
    budget
  );
  const tvItems = await assembleTvReleases(matchedEpisodes, budget, quality, hlsEnabled);
  const genericTvItems = (
    await enrichTvCandidates(
      unmatchedItems.filter((item) => matchesGenericSearchContext(item, context)),
      budget,
      await getConfiguredLanguagePolicy(),
      quality,
      hlsEnabled
    )
  ).flatMap((item) => generateGenericRssItems(item, quality, hlsEnabled, "tv"));

  const cleanedMovieQuery = trimmedQ.replace(/\s+\d{4}$/, "").trim();
  const moviePages = await Promise.all(
    movieSearchTerms([cleanedMovieQuery]).map((term) =>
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
  const movieItems = await assembleGenericMovieReleases(
    movieCandidates,
    budget,
    quality,
    hlsEnabled
  );

  const combined = dedupeNewznabItems([...tvItems, ...genericTvItems, ...movieItems]);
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
  const hlsEnabled = await isHlsEnabled();
  console.log(
    `[Mediathek] fetchMovieSearchResults: tmdbId=${movieData.tmdbId}, title="${movieData.title}", germanTitle="${movieData.germanTitle}", runtime=${movieData.runtime} min, quality=${quality}, minDuration=${minDuration}s`
  );

  // Search by German title and original title in parallel
  const searchTerms = movieSearchTerms([
    movieData.germanTitle,
    movieData.title,
    ...(movieData.aliases ?? []),
  ]);

  // Helper function to fetch results for a single search term
  async function fetchForTerm(searchTerm: string): Promise<ApiResultItem[] | null> {
    console.log(`[Mediathek] Searching MediathekView API for movie: "${searchTerm}"`);
    // A broadcaster/topic bearing the film's name must not crowd the bounded
    // source window with unrelated programmes before exact-title matching.
    const results = await queryContent([{ fields: ["title"], query: searchTerm }], 500, {
      requestBudget,
      deferLanguageSelection: true,
    });
    if (results === null) return null;
    console.log(`[Mediathek] API returned ${results.length} results for "${searchTerm}"`);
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
    console.log(`[Mediathek] No results found for movie`);
    const response = serializeRss(getEmptyRssResult(offset));
    return response;
  }

  console.log(`[Mediathek] Total results for movie matching: ${allResults.length}`);

  const filteredResults = allResults;
  console.log(`[Mediathek] Results after filtering: ${filteredResults.length}`);

  if (filteredResults.length === 0) {
    console.log(`[Mediathek] No results after filtering for movie`);
    const response = serializeRss(getEmptyRssResult(offset));
    return response;
  }

  // Match results against movie data
  const matchResults = await matchMovieItems(filteredResults, movieData, minDuration, hlsEnabled);

  if (matchResults.length === 0) {
    console.log(`[Mediathek] No matches found for movie`);
    const response = serializeRss(getEmptyRssResult(offset));
    return response;
  }

  const newznabItems = await assembleMovieReleases(
    matchResults,
    movieData,
    requestBudget,
    quality,
    hlsEnabled
  );

  console.log(
    `[Mediathek] Generated ${newznabItems.length} Newznab items for movie (quality: ${quality})`
  );

  const response = convertItemsToRss(dedupeNewznabItems(newznabItems), limit, offset, categoryIds);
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
  const hlsEnabled = await isHlsEnabled();

  // Strip trailing year from query (Radarr sends "Movie Title 2018")
  const cleanedQuery = query.replace(/\s+\d{4}$/, "").trim();
  const yearMatch = query.match(/\s+(\d{4})$/);
  const searchYear = yearMatch ? parseInt(yearMatch[1], 10) : null;

  console.log(
    `[Mediathek] fetchMovieSearchByQuery: query="${query}", cleanedQuery="${cleanedQuery}", year=${searchYear}, quality=${quality}, minDuration=${minDuration}s`
  );

  console.log(`[Mediathek] Searching MediathekView API for movie query: "${cleanedQuery}"`);
  const pages = await Promise.all(
    movieSearchTerms([cleanedQuery]).map((term) =>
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
  console.log(
    `[Mediathek] API returned ${results.length} results for movie query "${cleanedQuery}"`
  );

  if (results.length === 0) {
    console.log(`[Mediathek] No API response for movie query`);
    const response = serializeRss(getEmptyRssResult(offset));
    return response;
  }

  // Apply only the user-configured minimum duration; both transports are supported.
  const filteredResults = results.filter((item) => {
    if (minDuration > 0 && item.duration < minDuration) return false;
    return true;
  });

  console.log(
    `[Mediathek] Results after movie filtering (min ${minDuration}s): ${filteredResults.length}`
  );

  if (filteredResults.length === 0) {
    console.log(`[Mediathek] No movie results after filtering`);
    const response = serializeRss(getEmptyRssResult(offset));
    return response;
  }

  // The query year and optional metadata describe the search goal, not these
  // source videos. Do not stamp IDs or turn the broadcast timestamp into a year.
  const newznabItems = await assembleGenericMovieReleases(
    filteredResults,
    requestBudget,
    quality,
    hlsEnabled
  );

  console.log(
    `[Mediathek] Generated ${newznabItems.length} Newznab items for movie query (quality: ${quality})`
  );

  const response = convertItemsToRss(dedupeNewznabItems(newznabItems), limit, offset, categoryIds);
  return response;
}
