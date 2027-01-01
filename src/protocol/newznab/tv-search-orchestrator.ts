import { LRUCache } from "lru-cache";
import { cacheContextEpoch, registerSearchSnapshotClearHook } from "@/lib/cache";
import { createProcessSingleton } from "@/lib/process-singleton";
import { onCatalogueSynced } from "@/catalogue/sync";
import { onInventorySynced } from "@/inventory/sync";
import { getConfiguredLanguagePolicy, getMinDurationSeconds, getSetting } from "@/lib/settings";
import { logger } from "@/lib/logger";
import { configuredSetting } from "@/lib/settings-schema";
import { classifyLanguageEdition } from "@/lib/language-editions";
import {
  queryContent,
  queryContentWindow,
  type ContentSearchWindow,
} from "@/orchestration/content-search";
import { enrichTvCandidates } from "@/sources/registry";
import { resolveSeries } from "@/metadata";
import {
  applyRulesetFilters,
  getDesiredEpisodes,
  hasEpisodeCoordinates,
  applyDesiredEpisodeFilter,
  matchesUnknownTvCandidate,
  matchesNeutralCoordinatePlausibility,
  matchesGenericSearchContext,
  tvSearchContextKey,
} from "@/matching/pipeline";
import { SonarrUnavailableError, openSonarrSession } from "@/inventory/sonarr-provider";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { ensureRulesetsLoaded, getRulesetContext } from "@/matching/rulesets";
import {
  generateGenericRssItems,
  convertItemsToRss,
  serializeRss,
  getEmptyRssResult,
} from "./index";
import { tvSearchQueries, verifiedRuleTopics } from "@/matching/tv-search-terms";
import { listArrSeriesSnapshots } from "@/inventory/store";
import type { ApiResultItem, TvdbData, NewznabItem, TvSearchContext } from "@/types";
import {
  queryTvSearchCandidates,
  resolveArteCatalogueCandidates,
} from "@/orchestration/tv-search-candidates";
import {
  getQualityPreference,
  getReleaseEditionOptions,
  dedupeNewznabItems,
  assembleTvReleases,
} from "./mediathek-release";

const TV_SEARCH_CANDIDATE_LIMIT = 1500;
const TV_SEARCH_SNAPSHOT_TTL_MS = 60_000;
const TV_SEARCH_SNAPSHOT_MAX_ENTRIES = 32;
const MAX_NEUTRAL_TV_CANDIDATES = 12;
const NEUTRAL_ENRICHMENT_MAX_BUDGET_MS = 2_500;

interface TvSearchPageSnapshot {
  epoch: number;
  items: NewznabItem[];
  expiresAt: number;
}

const tvSearchPageSnapshots = createProcessSingleton(
  "protocol.newznab.tvSearchPageSnapshots",
  () =>
    new LRUCache<string, TvSearchPageSnapshot>({
      max: TV_SEARCH_SNAPSHOT_MAX_ENTRIES,
    })
);

/** Invalidate short-lived TV search pagination snapshots on settings, catalogue, or inventory changes. */
export function clearTvSearchPageSnapshots(): void {
  tvSearchPageSnapshots.clear();
}

onCatalogueSynced(() => clearTvSearchPageSnapshots());
onInventorySynced(() => clearTvSearchPageSnapshots());
registerSearchSnapshotClearHook(clearTvSearchPageSnapshots);

function getTvSearchSnapshot(key: string, offset: number): NewznabItem[] | null {
  if (offset <= 0) return null;
  const epoch = cacheContextEpoch();
  const entry = tvSearchPageSnapshots.get(key);
  if (!entry || entry.epoch !== epoch || Date.now() >= entry.expiresAt) {
    tvSearchPageSnapshots.delete(key);
    return null;
  }
  return entry.items;
}

function storeTvSearchSnapshot(key: string, items: NewznabItem[]): void {
  tvSearchPageSnapshots.set(key, {
    epoch: cacheContextEpoch(),
    items,
    expiresAt: Date.now() + TV_SEARCH_SNAPSHOT_TTL_MS,
  });
}

function createNeutralEnrichmentBudget(parentBudget: HttpRequestBudget): HttpRequestBudget | null {
  const remainingMs = Math.trunc(parentBudget.deadlineAt - Date.now());
  if (parentBudget.remainingAttempts <= 0 || remainingMs < 200) return null;
  return new HttpRequestBudget(
    Math.max(1, Math.min(16, parentBudget.remainingAttempts)),
    Math.max(1, Math.min(NEUTRAL_ENRICHMENT_MAX_BUDGET_MS, remainingMs))
  );
}

async function queryTvSourceCandidates(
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
  await ensureRulesetsLoaded(requestBudget);

  const snapshotKey = `${cacheContextEpoch()}:${getRulesetContext()}:${tvdbData.id}:${tvSearchContextKey(context)}:${quality}:${minDuration}`;
  const cachedItems = getTvSearchSnapshot(snapshotKey, offset);
  if (cachedItems) {
    return convertItemsToRss(cachedItems, limit, offset, categoryIds);
  }

  const searchQuery = context.query || tvdbData.germanName || tvdbData.name;
  logger.info(
    "Mediathek",
    `fetchSearchResultsById: tvdbId=${tvdbData.id}, name="${tvdbData.name}", germanName="${tvdbData.germanName}", season=${context.season}, episode=${context.episode}, quality=${quality}, minDuration=${minDuration}`
  );

  const desiredEpisodes = getDesiredEpisodes(tvdbData, context);
  logger.info("Mediathek", `Desired episodes: ${desiredEpisodes?.length ?? 0}`);
  if (hasEpisodeCoordinates(context) && desiredEpisodes?.length === 0) {
    if (tvdbData.sonarrUnavailable) throw new SonarrUnavailableError();
    logger.info(
      "Mediathek",
      `No desired episodes found for season=${context.season}, episode=${context.episode}, returning empty`
    );
    const response = serializeRss(getEmptyRssResult(offset));
    return response;
  }

  logger.info("Mediathek", `Searching MediathekView API with query: "${searchQuery}"`);
  const results = await queryTvSourceCandidates(tvdbData, context, requestBudget);
  if (results === null) throw new Error("Search provider unavailable");
  if (results.length === 0) {
    storeTvSearchSnapshot(snapshotKey, []);
    return serializeRss(getEmptyRssResult(offset));
  }

  logger.info("Mediathek", `API returned ${results.length} results`);
  if (results.length > 0) {
    const uniqueTopics = [...new Set(results.map((r) => r.topic))];
    logger.info(
      "Mediathek",
      `Unique topics in results: ${uniqueTopics.slice(0, 10).join(", ")}${uniqueTopics.length > 10 ? ` ... (${uniqueTopics.length} total)` : ""}`
    );
  }

  const ruleTopics = verifiedRuleTopics(tvdbData);
  const { matchedEpisodes, unmatchedItems } = await applyRulesetFilters(
    results,
    tvdbData,
    context.tvdbId,
    requestBudget,
    ruleTopics,
    queryContent
  );
  logger.info("Mediathek", `Matched episodes after ruleset filtering: ${matchedEpisodes.length}`);

  const tolerance = Number(
    configuredSetting(
      "matching.sonarr.tolerancePercent",
      await getSetting("matching.sonarr.tolerancePercent")
    )
  );
  const matchedDesiredEpisodes = applyDesiredEpisodeFilter(matchedEpisodes, tvdbData, context);
  logger.info("Mediathek", `Matched desired episodes: ${matchedDesiredEpisodes.length}`);

  const newznabItems = await assembleTvReleases(matchedDesiredEpisodes, requestBudget, quality);

  // Skip unnumbered neutral candidates when an exact episode search already yielded verified
  // releases; otherwise bound plausible neutral candidates and isolate their enrichment budget
  // so long-running series (e.g. Tatort) never paginate through hundreds of unrelated extras.
  let sourceCandidates: NewznabItem[] = [];
  if (!(context.episode && newznabItems.length > 0)) {
    const languagePolicy = await getConfiguredLanguagePolicy();
    const neutralItems = unmatchedItems
      .filter((item) => {
        if (
          !matchesUnknownTvCandidate(item, context, tvdbData, ruleTopics) ||
          !matchesNeutralCoordinatePlausibility(
            item,
            context,
            desiredEpisodes,
            minDuration,
            tolerance
          )
        ) {
          return false;
        }
        // Drop title-obvious excluded accessibility editions before the neutral cap so AD/DGS/KS
        // duplicates never crowd out standard-edition candidates or waste enrichment calls.
        const edition = classifyLanguageEdition(item);
        return !(
          (edition.audioDescription && !languagePolicy.includeAudioDescription) ||
          (edition.signLanguage && !languagePolicy.includeSignLanguage) ||
          (edition.clearSpeech && !languagePolicy.includeClearSpeech)
        );
      })
      .slice(0, MAX_NEUTRAL_TV_CANDIDATES);
    const neutralBudget =
      neutralItems.length > 0 ? createNeutralEnrichmentBudget(requestBudget) : null;
    if (neutralItems.length > 0 && neutralBudget) {
      const [enrichedNeutral, editionOptions] = await Promise.all([
        enrichTvCandidates(neutralItems, neutralBudget, languagePolicy),
        getReleaseEditionOptions(),
      ]);
      sourceCandidates = enrichedNeutral.flatMap((item) =>
        generateGenericRssItems(item, quality, "tv", editionOptions)
      );
    }
  }
  logger.info("Mediathek", `Generated ${newznabItems.length} Newznab items (quality: ${quality})`);

  const allItems = dedupeNewznabItems([...newznabItems, ...sourceCandidates]);
  storeTvSearchSnapshot(snapshotKey, allItems);
  const response = convertItemsToRss(allItems, limit, offset, categoryIds);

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
        const show = await resolveSeries({ tvdbId: owners[0].tvdbId }, budget);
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

  let results = await queryTvSearchCandidates(context, budget);
  if (results === null) {
    throw new Error("Search provider unavailable");
  }

  results = await resolveArteCatalogueCandidates(results, budget);
  if (results === null) throw new Error("Search provider unavailable");
  const { matchedEpisodes, unmatchedItems } = await applyRulesetFilters(
    results,
    undefined,
    context.tvdbId,
    budget,
    [],
    queryContent
  );
  const matchedDesiredEpisodes = applyDesiredEpisodeFilter(matchedEpisodes, null, context);
  const newznabItems = await assembleTvReleases(matchedDesiredEpisodes, budget, quality);

  // Coordinate-only candidates may span unrelated shows, so publish only items
  // tied to a ruleset unless the caller also supplied a text query.
  const hasTextQuery = !!trimmedQ;
  let enrichedCandidates: ApiResultItem[] = [];
  let editionOptions: Awaited<ReturnType<typeof getReleaseEditionOptions>> = {
    dualAudioEnabled: false,
  };
  if (hasTextQuery) {
    const [policy, opts] = await Promise.all([
      getConfiguredLanguagePolicy(),
      getReleaseEditionOptions(),
    ]);
    editionOptions = opts;
    enrichedCandidates = await enrichTvCandidates(
      unmatchedItems.filter(
        (item) =>
          matchesGenericSearchContext(item, context) ||
          ((hasEpisodeCoordinates(context) || context.tvdbId !== null) &&
            matchesUnknownTvCandidate(item, context))
      ),
      budget,
      policy
    );
  }
  const genericItems: NewznabItem[] = hasTextQuery
    ? enrichedCandidates
        .filter((item) => matchesGenericSearchContext(item, context))
        .flatMap((item) => generateGenericRssItems(item, quality, undefined, editionOptions))
    : [];
  const unknownCandidates =
    hasTextQuery && (hasEpisodeCoordinates(context) || context.tvdbId !== null)
      ? enrichedCandidates
          .filter((item) => matchesUnknownTvCandidate(item, context))
          .flatMap((item) => generateGenericRssItems(item, quality, "tv", editionOptions))
      : [];

  const allItems = dedupeNewznabItems([...newznabItems, ...genericItems, ...unknownCandidates]);
  const response = convertItemsToRss(allItems, limit, offset, categoryIds);

  return response;
}
