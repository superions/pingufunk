import { createHash } from "node:crypto";
import { getIndexerBaseUrl } from "@/lib/indexer-url";
import { cacheContextEpoch } from "@/lib/cache";
import { getDatabaseCacheScope } from "@/lib/database-identity";
import { getConfiguredLanguagePolicy, getCredentialSetting, getSetting } from "@/lib/settings";
import { isWritableSettingKey } from "@/lib/settings-schema";
import { isCredentialSettingKey } from "@/lib/settings-redaction";
import { LANGUAGE_POLICY_SETTING_KEY } from "@/lib/language-policy";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { selectLanguageVariants } from "@/lib/language-editions";
import { eligibleRenditionItem } from "@/lib/rendition-quality";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { describeError, logger } from "@/lib/logger";
import { recordActivity } from "@/lib/activity-log";
import { mediathekSearchAdapter } from "@/orchestration/mediathek-search";
import { youtubeSearchAdapter, youtubeSearchContext } from "@/orchestration/youtube/search";
import type { ApiResultItem } from "@/types";
import type {
  ContentQueryField,
  ContentSearchOptions,
  ContentSearchWindow,
  SearchProviderId,
} from "@/types/provider";
export type { ContentSearchWindow, SearchProviderId } from "@/types/provider";

// Preserve the shipped RSS reservation without importing a concrete API into the coordinator.
export const RSS_SYNC_CANDIDATE_LIMIT = 6000;
export const RSS_SOURCE_WINDOW_ATTEMPTS = mediathekSearchAdapter.rssWindowAttempts;
export const SEARCH_PROVIDER_IDS = [
  ...mediathekSearchAdapter.providerIds,
  ...youtubeSearchAdapter.providerIds,
];
const MAX_PENDING_SEARCHES = 128;
const pendingSearches = new Map<string, Promise<ApiResultItem[] | null>>();

/** Fingerprint source identity and mutable matching policy without exposing secrets in keys. */
export async function searchCacheContext(): Promise<string> {
  const keys = [
    ...mediathekSearchAdapter.cacheSettingKeys,
    ...youtubeSearchAdapter.cacheSettingKeys,
    "download.quality",
    "matching.strategy",
    "matching.threshold",
    "matching.minDuration",
    LANGUAGE_POLICY_SETTING_KEY,
    "api.tvdb.key",
    "api.tvdb.pin",
    "api.tmdb.key",
    "integration.sonarr.enabled",
    "integration.sonarr.url",
    "integration.sonarr.windowDays",
    "integration.sonarr.inventoryMaxMiB",
    "integration.sonarr.tagFilter",
    "matching.sonarr.tolerancePercent",
    "api.sonarr.key",
    "integration.radarr.enabled",
    "integration.radarr.url",
    "integration.radarr.inventoryMaxMiB",
    "integration.radarr.tagFilter",
    "inventory.includeCutoffUnmet",
    "matching.movie.tolerancePercent",
    "matching.movie.yearTolerance",
    "api.radarr.key",
  ];
  const sonarrEnabled = (await getSetting("integration.sonarr.enabled")) === "true";
  const radarrEnabled = (await getSetting("integration.radarr.enabled")) === "true";
  const values = await Promise.all(
    keys.map((key) => {
      if (
        (key === "api.sonarr.key" && !sonarrEnabled) ||
        (key === "api.radarr.key" && !radarrEnabled)
      ) {
        return Promise.resolve(null);
      }
      if (isCredentialSettingKey(key)) return getCredentialSetting(key);
      if (isWritableSettingKey(key)) return getSetting(key);
      return Promise.resolve(null);
    })
  );
  return createHash("sha256")
    .update(
      JSON.stringify([
        cacheContextEpoch(),
        getDatabaseCacheScope(),
        getIndexerBaseUrl(),
        values,
        await youtubeSearchContext(),
      ])
    )
    .digest("hex")
    .slice(0, 24);
}

/**
 * One bounded source window for GUI and indexer consumers. The GUI may explain
 * partial sources; automatic matching must use queryContent's fail-closed wrapper.
 */
export async function queryContentWindow(
  queries: ContentQueryField[],
  size: number,
  options: ContentSearchOptions = {},
  providerId?: SearchProviderId
): Promise<ContentSearchWindow> {
  if (options.arteSeries && !options.requestBudget)
    options = { ...options, requestBudget: new HttpRequestBudget() };
  const deadlineAt = Math.min(
    options.deadlineAt ?? Date.now() + 20_000,
    options.requestBudget?.deadlineAt ?? Infinity
  );
  try {
    const policy = await getConfiguredLanguagePolicy();
    // Isolate supplemental YouTube budget when running alongside MediathekView so slow yt-dlp
    // probes can never deplete the caller's shared attempt counter or starve downstream enrichment.
    const remainingBudgetMs = Math.trunc(deadlineAt - Date.now());
    const youtubeOptions: ContentSearchOptions =
      !providerId &&
      options.requestBudget &&
      options.requestBudget.remainingAttempts > 0 &&
      remainingBudgetMs > 0
        ? {
            ...options,
            deadlineAt: Math.min(deadlineAt, Date.now() + 5_000),
            requestBudget: new HttpRequestBudget(
              Math.max(1, Math.min(12, options.requestBudget.remainingAttempts)),
              Math.max(1, Math.min(5_000, remainingBudgetMs))
            ),
          }
        : { ...options, deadlineAt };
    const [base, supplemental] = await Promise.all([
      providerId === "youtube"
        ? null
        : mediathekSearchAdapter.searchWindow(
            queries,
            size,
            { ...options, deadlineAt },
            providerId
          ),
      providerId && providerId !== "youtube"
        ? null
        : youtubeSearchAdapter.searchWindow(queries, size, youtubeOptions, providerId),
    ]);
    const baseComplete = base ? (base.coverage.baseComplete ?? base.coverage.complete) : false;
    const failedSources = [
      ...(base?.coverage.sources ?? []),
      ...(supplemental?.coverage.sources ?? []),
    ]
      .filter((source) => source.state === "failed")
      .map((source) => source.providerId);
    if (failedSources.length > 0 && baseComplete) {
      logger.warn("ContentSearch", "Partial source outage; continuing with available sources", {
        failedSources,
      });
      recordActivity({
        category: "search",
        type: "source.partial",
        target: failedSources.join(","),
        outcome: "partial",
        errorCode: `partial_${failedSources.join("_")}`,
      });
    }
    const complete = base
      ? base.coverage.complete && (supplemental?.coverage.complete ?? true)
      : (supplemental?.coverage.complete ?? false);
    const hasPartialGracefulBase =
      !complete &&
      providerId !== "youtube" &&
      (baseComplete || Boolean(supplemental?.coverage.sources.length));
    const window: ContentSearchWindow = {
      items: [...(base?.items ?? []), ...(supplemental?.items ?? [])],
      coverage: {
        complete,
        ...(hasPartialGracefulBase
          ? { baseComplete }
          : supplemental?.coverage.sources.length && providerId === "youtube"
            ? { baseComplete: complete }
            : {}),
        candidateWindowLimited: !!(
          base?.coverage.candidateWindowLimited || supplemental?.coverage.candidateWindowLimited
        ),
        sources: [...(base?.coverage.sources ?? []), ...(supplemental?.coverage.sources ?? [])],
      },
    };
    const available = window.items.map((item) => eligibleRenditionItem(item));
    for (const item of available)
      recordDecision(
        "language",
        item.audioLanguage ? "language_verified" : "language_unknown",
        item.audioLanguage ? "proven" : "missing"
      );
    return {
      ...window,
      items: options.deferLanguageSelection ? available : selectLanguageVariants(available, policy),
    };
  } catch (error) {
    logger.error("ContentSearch", "Provider search failed", {
      provider: providerId ?? "all",
      ...describeError(error),
    });
    throw new Error("Content source unavailable");
  }
}

/** Source-owned classification, never inferred separately by a GUI consumer. */
export function contentProviderForItem(item: ApiResultItem): SearchProviderId {
  if (item.sourceProviderId === "youtube") return youtubeSearchAdapter.providerForItem(item);
  return mediathekSearchAdapter.providerForItem(item);
}

async function queryContentUncoalesced(
  queries: ContentQueryField[],
  size: number,
  options: ContentSearchOptions = {}
): Promise<ApiResultItem[] | null> {
  try {
    const result = await queryContentWindow(queries, size, options);
    if (!(result.coverage.baseComplete ?? result.coverage.complete)) return null;
    return options.deferLanguageSelection ? result.items : result.items.slice(0, size);
  } catch {
    return null;
  }
}

/** Share only simultaneous identical searches; never retain failures or expiring media URLs. */
export async function queryContent(
  queries: ContentQueryField[],
  size: number,
  options: ContentSearchOptions = {}
): Promise<ApiResultItem[] | null> {
  // An explicit caller deadline is part of its contract and must not inherit
  // another request's remaining budget through coalescing.
  if (options.deadlineAt !== undefined || options.requestBudget)
    return queryContentUncoalesced(queries, size, options);
  const context = await searchCacheContext();
  const key = JSON.stringify([context, queries, size, options]);
  const pending = pendingSearches.get(key);
  if (pending) return pending;
  if (pendingSearches.size >= MAX_PENDING_SEARCHES) return null;
  const operation = queryContentUncoalesced(queries, size, options);
  pendingSearches.set(key, operation);
  try {
    return await operation;
  } finally {
    if (pendingSearches.get(key) === operation) pendingSearches.delete(key);
  }
}
