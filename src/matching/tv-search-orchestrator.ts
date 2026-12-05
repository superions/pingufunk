import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import {
  getConfiguredLanguagePolicy,
  queryContent,
  queryContentWindow,
  type ContentSearchWindow,
} from "@/orchestration/content-search";
import { enrichTvCandidates } from "@/sources/registry";
import { resolveSeries } from "@/metadata";
import {
  matchSonarrEpisodes,
  applyRulesetFilters,
  getDesiredEpisodes,
  hasEpisodeCoordinates,
  applyDesiredEpisodeFilter,
  matchesUnknownTvCandidate,
  matchesGenericSearchContext,
} from "@/matching/pipeline";
import { SonarrUnavailableError, openSonarrSession } from "@/inventory/sonarr-provider";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { ensureRulesetsLoaded } from "@/matching/rulesets";
import {
  generateGenericRssItems,
  convertItemsToRss,
  serializeRss,
  getEmptyRssResult,
} from "@/protocol/newznab";
import { tvSearchQueries, verifiedRuleTopics } from "@/matching/tv-search-terms";
import { listArrSeriesSnapshots } from "@/inventory/store";
import type { ApiResultItem, TvdbData, NewznabItem, TvSearchContext } from "@/types";
import {
  queryTvSearchCandidates,
  resolveArteCatalogueCandidates,
} from "@/matching/tv-search-candidates";
import {
  getQualityPreference,
  isHlsEnabled,
  dedupeNewznabItems,
  assembleTvReleases,
} from "@/matching/mediathek-release";

const TV_SEARCH_CANDIDATE_LIMIT = 1500;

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
