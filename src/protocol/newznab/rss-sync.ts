import { LRUCache } from "lru-cache";
import { cacheContextEpoch, registerSearchSnapshotClearHook } from "@/lib/cache";
import { createProcessSingleton } from "@/lib/process-singleton";
import { onCatalogueSynced } from "@/catalogue/sync";
import { onInventorySynced } from "@/inventory/sync";
import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { matchesArrTagFilter, readArrTagFilter } from "@/lib/arr-tag-filter";
import { queryContent, RSS_SYNC_CANDIDATE_LIMIT } from "@/orchestration/content-search";
import { getBaseSeriesForRss } from "@/metadata";
import { getSonarrRssMatches } from "@/orchestration/sonarr-rss";
import {
  matchMovieItems,
  movieSourceTitle,
  normalizeMovieTitle,
  applyRulesetFilters,
} from "@/matching/pipeline";
import { resolveArteCatalogueCandidates } from "@/orchestration/tv-search-candidates";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { ensureRulesetsLoaded } from "@/matching/rulesets";
import { convertItemsToRss, serializeRss, getEmptyRssResult } from "@/protocol/newznab";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { describeError, logger } from "@/lib/logger";
import { recordActivity } from "@/lib/activity-log";
import { getRadarrMonitoredMovies } from "@/inventory/radarr-provider";
import { arrMovieToTmdbData, listArrMovieSnapshots } from "@/inventory/store";
import type { ApiResultItem, MatchedEpisodeInfo, NewznabItem, TmdbMovieData } from "@/types";
import {
  getQualityPreference,
  dedupeNewznabItems,
  assembleTvReleases,
  assembleRecentMovieReleases,
} from "./mediathek-release";

const RSS_SNAPSHOT_TTL_MS = 60_000;
const RSS_SNAPSHOT_MAX_ENTRIES = 16;
// Reserve wall-clock headroom for source enrichment (`enrichTvMatches`) so optional
// Sonarr RSS work can never starve resolution/audio proof or turn healthy RSS into HTTP 503.
const TV_RSS_ENRICHMENT_RESERVE_MS = 6_000;
const TV_RSS_SONARR_MAX_BUDGET_MS = 4_000;
const TV_RSS_SONARR_MIN_ATTEMPTS = 12;

interface RssPageSnapshot {
  epoch: number;
  items: NewznabItem[];
  expiresAt: number;
}

const rssPageSnapshots = createProcessSingleton(
  "protocol.newznab.rssPageSnapshots",
  () => new LRUCache<string, RssPageSnapshot>({ max: RSS_SNAPSHOT_MAX_ENTRIES })
);

/** Invalidate short-lived RSS pagination snapshots (called on settings, catalogue or inventory changes). */
export function clearRssPageSnapshots(): void {
  rssPageSnapshots.clear();
}

onCatalogueSynced(() => clearRssPageSnapshots());
onInventorySynced(() => clearRssPageSnapshots());
registerSearchSnapshotClearHook(clearRssPageSnapshots);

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

async function computeTvRssItems(budget: HttpRequestBudget): Promise<NewznabItem[]> {
  await ensureRulesetsLoaded(budget);
  const quality = await getQualityPreference();

  // Fetch the primary catalogue window FIRST so optional Sonarr matching can never starve
  // catalogue retrieval, ARTE resolution, or downstream source enrichment into HTTP 503.
  // `total` below counts verified matches in this bounded source window only.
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
    null,
    budget,
    undefined,
    queryContent
  );

  // Give optional Sonarr matching an isolated sub-budget that preserves enrichment headroom.
  // HttpRequestBudget requires attempts in 1..32 and timeoutMs in 1..15_000; when remaining time
  // is already inside the enrichment reserve, a 1ms sub-budget lets pure in-memory Phase A matching
  // finish while Phase B I/O backfill skips immediately.
  const remainingBeforeEnrichment = Math.trunc(
    budget.deadlineAt - Date.now() - TV_RSS_ENRICHMENT_RESERVE_MS
  );
  const sonarrBudget =
    remainingBeforeEnrichment >= 400
      ? new HttpRequestBudget(
          Math.max(1, Math.min(32, Math.max(TV_RSS_SONARR_MIN_ATTEMPTS, budget.remainingAttempts))),
          Math.min(TV_RSS_SONARR_MAX_BUDGET_MS, remainingBeforeEnrichment)
        )
      : new HttpRequestBudget(1, 1);
  let supplementalMatches: MatchedEpisodeInfo[] = [];
  try {
    supplementalMatches = await getSonarrRssMatches(getBaseSeriesForRss, sonarrBudget, results);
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

  // Partial optional Sonarr outage never converts a healthy catalogue RSS into HTTP 503.
  const newznabItems = await assembleTvReleases(
    [...matchedEpisodes, ...supplementalMatches],
    budget,
    quality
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
  const [rawIncludeCutoff, rawRadarrTagFilter] = await Promise.all([
    getSetting("inventory.includeCutoffUnmet").catch(() => null),
    getSetting("integration.radarr.tagFilter").catch(() => null),
  ]);
  const includeCutoffUnmet = rawIncludeCutoff === "true";
  const radarrTagFilter = readArrTagFilter(rawRadarrTagFilter);

  // Prefer persistent read-only ArrMovie snapshot when populated (zero live Radarr API calls).
  const allSnapshotMovies = await listArrMovieSnapshots();
  const movies =
    allSnapshotMovies.length > 0
      ? allSnapshotMovies
          .filter(
            (movie) =>
              movie.monitored &&
              movie.isAvailable !== false &&
              (!movie.hasFile || (includeCutoffUnmet && movie.cutoffUnmet === true)) &&
              matchesArrTagFilter(movie.tags, radarrTagFilter)
          )
          .map(arrMovieToTmdbData)
      : await getRadarrMonitoredMovies(budget);
  if (movies.length === 0) return [];
  const quality = await getQualityPreference();
  const minimum = await getMinDurationSeconds();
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
      ...(await matchMovieItems([...candidates], movie, minimum))
        .filter(({ titleMatch }) => titleMatch === "exact")
        .map((match) => ({ match, movie }))
    );
  }
  const items = await assembleRecentMovieReleases(matches, budget, quality);
  if (Date.now() >= budget.deadlineAt || epoch !== cacheContextEpoch())
    throw new Error("Search provider unavailable");
  return dedupeNewznabItems(items).sort(
    (a, b) =>
      Date.parse(b.pubDate) - Date.parse(a.pubDate) || a.guid.value.localeCompare(b.guid.value)
  );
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
  // Give TV and Movie RSS isolated request budgets so heavy Sonarr/ARTE activity
  // cannot starve movie RSS attempts (or vice versa) inside a mixed-category poll.
  const tvBudget = new HttpRequestBudget();
  const movieBudget = new HttpRequestBudget();
  const [tvResult, movieResult] = await Promise.allSettled([
    computeTvRssItems(tvBudget),
    computeMovieRssItems(movieBudget),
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
