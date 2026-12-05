import { createHash } from "node:crypto";
import { getIndexerBaseUrl } from "@/lib/indexer-url";
import { cacheContextEpoch } from "@/lib/cache";
import { getSetting } from "@/lib/settings";
import { LANGUAGE_POLICY_SETTING_KEY, readLanguagePolicy } from "@/lib/language-policy";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { selectLanguageVariants } from "./language-editions";
import { eligibleRenditionItem } from "./rendition-quality";
import { recordDecision } from "@/server/decision-diagnostics";
import { describeError, logger } from "@/lib/logger";
import { recordActivity } from "@/server/activity-log";
import { mediathekSearchAdapter } from "@/providers/mediathek/search";
import { youtubeSearchAdapter, youtubeSearchContext } from "@/providers/youtube/search";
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
    "download.enableHLS",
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
    "matching.sonarr.tolerancePercent",
    "api.sonarr.key",
    "integration.radarr.enabled",
    "integration.radarr.url",
    "integration.radarr.inventoryMaxMiB",
    "matching.movie.tolerancePercent",
    "matching.movie.yearTolerance",
    "api.radarr.key",
  ];
  const sonarrEnabled = (await getSetting("integration.sonarr.enabled")) === "true";
  const radarrEnabled = (await getSetting("integration.radarr.enabled")) === "true";
  const values = await Promise.all(
    keys.map((key) =>
      (key === "api.sonarr.key" && !sonarrEnabled) || (key === "api.radarr.key" && !radarrEnabled)
        ? null
        : getSetting(key)
    )
  );
  return createHash("sha256")
    .update(
      JSON.stringify([
        cacheContextEpoch(),
        process.env.DATABASE_URL ?? null,
        getIndexerBaseUrl(),
        values,
        await youtubeSearchContext(),
      ])
    )
    .digest("hex")
    .slice(0, 24);
}

export async function getConfiguredLanguagePolicy() {
  return readLanguagePolicy(await getSetting(LANGUAGE_POLICY_SETTING_KEY));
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
    const hlsEnabled = true;
    const policy = await getConfiguredLanguagePolicy();
    const [base, supplemental] = await Promise.all([
      providerId === "youtube"
        ? null
        : mediathekSearchAdapter.searchWindow(
            queries,
            size,
            { ...options, deadlineAt },
            hlsEnabled,
            providerId
          ),
      providerId && providerId !== "youtube"
        ? null
        : youtubeSearchAdapter.searchWindow(
            queries,
            size,
            { ...options, deadlineAt },
            hlsEnabled,
            providerId
          ),
    ]);
    const baseComplete = base
      ? base.coverage.sources.some((source) => source.state === "complete") &&
        (base.coverage.complete ||
          base.coverage.sources
            .filter((source) => source.state === "failed")
            .every((source) => source.providerId === "srf"))
      : false;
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
    const window: ContentSearchWindow = {
      items: [...(base?.items ?? []), ...(supplemental?.items ?? [])],
      coverage: {
        complete,
        ...(supplemental?.coverage.sources.length
          ? {
              baseComplete:
                providerId === "youtube"
                  ? complete
                  : base?.coverage.complete === false
                    ? false
                    : baseComplete || complete,
            }
          : {}),
        candidateWindowLimited: !!(
          base?.coverage.candidateWindowLimited || supplemental?.coverage.candidateWindowLimited
        ),
        sources: [...(base?.coverage.sources ?? []), ...(supplemental?.coverage.sources ?? [])],
      },
    };
    const available = window.items.map((item) => eligibleRenditionItem(item, hlsEnabled));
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
