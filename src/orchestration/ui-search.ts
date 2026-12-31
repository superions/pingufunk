import { getCategoriesForTopics, type CategoryType } from "@/metadata/category";
import {
  getConfiguredLanguagePolicy,
  getMinDurationSeconds,
  withSettingsSnapshot,
} from "@/lib/settings";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import {
  queryContentWindow,
  contentProviderForItem,
  SEARCH_PROVIDER_IDS,
  type SearchProviderId,
} from "@/orchestration/content-search";
import { selectLanguageVariants } from "@/lib/language-editions";
import { arteVideoId, enrichSourceAudio } from "@/sources/registry";
import { getStoredEnrichments, type StoredEnrichmentRow } from "@/sources/enrichment-store";
import { hydrateMultiSlotItemFromStore } from "@/sources/enrichment-renditions";
import { eligibleRenditionItem, resolutionBucket, selectRenditions } from "@/lib/rendition-quality";
import type { ApiResultItem, UiNzbDownloads, UiSearchCoverage } from "@/types";
import { catalogueMetadata } from "@/lib/catalogue-metadata";

interface UiSearchParams {
  q: string;
  limit: number;
  type: "all" | "movie" | "series" | null;
  provider: SearchProviderId | null;
  providerForm: boolean;
  channelFilter: string;
}

type ParsedUiSearchParams =
  { ok: true; params: UiSearchParams } | { ok: false; status: number; error: string };

type BuildNzbPayloadFn = (item: ApiResultItem) => {
  nzbDownloads: UiNzbDownloads;
  nzbFingerprints: UiNzbDownloads;
};

const PROVIDERS = SEARCH_PROVIDER_IDS;
const MAX_QUERY_LENGTH = 256;
const MAX_CHANNEL_LENGTH = 64;
const MAX_GUI_RESULTS = 100;

export function parseUiSearchParams(params: URLSearchParams): ParsedUiSearchParams {
  const q = params.get("q")?.trim() ?? "";
  const rawLimit = params.get("limit") ?? "50";
  const type = params.get("type");
  const provider = params.get("provider");
  const rawProviders = params.get("providers");
  const rawChannel = params.get("channel");
  const channelFilter = rawChannel?.trim() ?? "";

  if (!q || q.length < 2) return { ok: false, status: 200, error: "Query too short" };
  if (
    q.length > MAX_QUERY_LENGTH ||
    /[\x00-\x1f\x7f]/.test(params.get("q") ?? "") ||
    (rawChannel !== null &&
      (rawChannel.length > MAX_CHANNEL_LENGTH || /[\x00-\x1f\x7f]/.test(rawChannel))) ||
    ["q", "limit", "type", "provider", "providers", "channel"].some(
      (key) => params.getAll(key).length > 1
    ) ||
    !/^\d{1,3}$/.test(rawLimit) ||
    Number(rawLimit) < 1 ||
    Number(rawLimit) > MAX_GUI_RESULTS ||
    (type !== null && !["all", "movie", "series"].includes(type)) ||
    (provider !== null && !PROVIDERS.includes(provider as SearchProviderId)) ||
    (rawProviders !== null && rawProviders !== "true" && rawProviders !== "false")
  ) {
    return { ok: false, status: 400, error: "Invalid search parameters" };
  }

  return {
    ok: true,
    params: {
      q,
      limit: Number(rawLimit),
      type: type as "all" | "movie" | "series" | null,
      provider: provider as SearchProviderId | null,
      providerForm: rawProviders === "true" || provider !== null,
      channelFilter,
    },
  };
}

function itemSlotUrls(item: ApiResultItem): string[] {
  const urls = [item.url_video_hd, item.url_video, item.url_video_low];
  if (item.sourceRef || item.sourceProviderId === "youtube") urls.push(item.url_website);
  return urls.filter(Boolean);
}

function resolveAvailableUntilIso(
  item: ApiResultItem,
  storedRow: StoredEnrichmentRow | undefined,
  nowMs: number
): string | null {
  const storedMs = storedRow?.availableUntil?.getTime();
  if (storedMs !== undefined && Number.isFinite(storedMs) && storedMs > nowMs) {
    return storedRow!.availableUntil!.toISOString();
  }
  const endsAt =
    item.sourceAvailability?.state === "declared_rights" ? item.sourceAvailability.endsAt : null;
  return endsAt !== null && Number.isFinite(endsAt * 1000) && endsAt * 1000 > nowMs
    ? new Date(endsAt * 1000).toISOString()
    : null;
}

function resolveItemResolution(
  item: ApiResultItem,
  storedRow: StoredEnrichmentRow | undefined
): string | null {
  const dim = item.sourceVideoDimensions?.[0];
  const width = dim?.width ?? storedRow?.width ?? null;
  const height = dim?.height ?? storedRow?.height ?? null;
  const bucket = width && height ? resolutionBucket(width, height) : null;
  return bucket && bucket !== "UNKNOWN" ? bucket : null;
}

function formatSearchResult(
  item: ApiResultItem,
  providerForm: boolean,
  storedRow: StoredEnrichmentRow | undefined,
  nowMs: number,
  buildNzb: BuildNzbPayloadFn,
  category?: CategoryType
) {
  const defaultId = `${item.channel}-${item.topic}-${item.title}-${item.filmlisteTimestamp}`;
  const resolution = resolveItemResolution(item, storedRow);
  const availableUntil = resolveAvailableUntilIso(item, storedRow, nowMs);
  const subtitleLanguages = item.subtitleLanguages?.length
    ? [...new Set(item.subtitleLanguages)]
    : item.subtitleLanguage
      ? [item.subtitleLanguage]
      : undefined;
  return {
    // Preserve shipped GUI IDs; neither source hashes nor rendition facts manufacture a new identity.
    id: providerForm && contentProviderForItem(item) === "srf" ? (item.id ?? defaultId) : defaultId,
    channel: item.channel,
    topic: item.topic,
    title: item.title,
    description: item.description,
    timestamp: item.filmlisteTimestamp,
    duration: item.duration,
    size: item.size,
    url_video: item.url_video,
    url_video_hd: item.url_video_hd,
    url_video_low: item.url_video_low,
    url_website: item.url_website,
    ...catalogueMetadata(item),
    ...(resolution ? { resolution } : {}),
    ...(subtitleLanguages ? { subtitleLanguages } : {}),
    ...(availableUntil ? { availableUntil } : {}),
    category,
    ...(providerForm ? { providerId: contentProviderForItem(item) } : {}),
    ...buildNzb(item),
  };
}

/** Execute a Web-UI content search with enrichment hydration, language filtering, and coverage tracking. */
export async function executeUiSearch(
  params: UiSearchParams,
  buildNzb: BuildNzbPayloadFn
): Promise<{ status: number; body: Record<string, unknown> }> {
  return withSettingsSnapshot(async () => {
    const requestBudget = new HttpRequestBudget();
    const minDuration = params.type === "movie" ? await getMinDurationSeconds() : 0;
    const window = await queryContentWindow(
      [{ fields: ["topic", "title"], query: params.q }],
      100,
      { requestBudget, deferLanguageSelection: true },
      params.provider ?? undefined
    );

    const arteSources = window.items.filter((item) => arteVideoId(item.url_website));
    const arteEditions = arteSources.length
      ? await enrichSourceAudio(arteSources, requestBudget)
      : new Map<ApiResultItem, ApiResultItem[]>();

    // Zero-latency read-only SourceEnrichment hydration (0 external calls).
    const lookupUrls = window.items
      .filter((item) => !arteVideoId(item.url_website))
      .flatMap(itemSlotUrls);
    const storedMap =
      lookupUrls.length > 0
        ? await getStoredEnrichments(lookupUrls)
        : new Map<string, StoredEnrichmentRow>();

    const storedRowByItem = new Map<ApiResultItem, StoredEnrichmentRow>();
    const hydratedItems = window.items.flatMap((item) => {
      if (arteVideoId(item.url_website)) return arteEditions.get(item) ?? [item];
      const { hydrated, stored, unavailable } = hydrateMultiSlotItemFromStore(item, storedMap);
      if (unavailable) return [];
      if (stored) storedRowByItem.set(hydrated, stored);
      return [hydrated];
    });

    const broadcastSortKey = (item: ApiResultItem) =>
      item.contentDates?.broadcastAt ?? item.filmlisteTimestamp;
    const eligiblePairs = hydratedItems
      .map((hydrated) => ({
        item: eligibleRenditionItem(hydrated),
        storedRow: storedRowByItem.get(hydrated),
      }))
      .filter(
        ({ item }) => item.duration >= minDuration && selectRenditions(item, "all").length > 0
      );
    const storedRowByEligible = new Map<ApiResultItem, StoredEnrichmentRow | undefined>(
      eligiblePairs.map(({ item, storedRow }) => [item, storedRow])
    );
    const eligibleAll = selectLanguageVariants(
      eligiblePairs.map(({ item }) => item),
      await getConfiguredLanguagePolicy()
    ).sort(
      (a, b) =>
        broadcastSortKey(b) - broadcastSortKey(a) || b.filmlisteTimestamp - a.filmlisteTimestamp
    );

    // Resolve topic categories before applying media-type filtering so `type=series` excludes
    // classified movies and `type=movie` excludes classified TV series (preserving `unknown`
    // topics when TMDB is unconfigured or inconclusive). When a channel filter is active,
    // prioritize its topics first within the bounded TMDB lookup budget.
    const shouldFilterByType = params.type === "series" || params.type === "movie";
    const topicsForTypeFilter = shouldFilterByType
      ? params.channelFilter
        ? [
            ...new Set([
              ...eligibleAll
                .filter(
                  (item) => item.channel.trim().toLowerCase() === params.channelFilter.toLowerCase()
                )
                .map((i) => i.topic),
              ...eligibleAll.map((i) => i.topic),
            ]),
          ]
        : [...new Set(eligibleAll.map((i) => i.topic))]
      : [];
    const categories = shouldFilterByType
      ? await getCategoriesForTopics(topicsForTypeFilter)
      : new Map<string, CategoryType>();

    const eligibleTyped =
      params.type === "series"
        ? eligibleAll.filter((item) => categories.get(item.topic) !== "movie")
        : params.type === "movie"
          ? eligibleAll.filter((item) => categories.get(item.topic) !== "tv")
          : eligibleAll;

    const channels = [
      ...new Set(eligibleTyped.map((item) => item.channel.trim()).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b, "de"));
    const eligible = params.channelFilter
      ? eligibleTyped.filter(
          (item) => item.channel.trim().toLowerCase() === params.channelFilter.toLowerCase()
        )
      : eligibleTyped;

    const coverage: UiSearchCoverage = {
      ...window.coverage,
      eligibleCount: eligible.length,
      returnedCount: Math.min(params.limit, eligible.length),
      resultLimitReached: eligible.length > params.limit,
    };
    const selected = eligible.slice(0, params.limit);
    const resultCategories = shouldFilterByType
      ? categories
      : await getCategoriesForTopics([...new Set(selected.map((i) => i.topic))]);
    const nowMs = Date.now();
    const results = selected.map((item) =>
      formatSearchResult(
        item,
        params.providerForm,
        arteVideoId(item.url_website) ? undefined : storedRowByEligible.get(item),
        nowMs,
        buildNzb,
        resultCategories.get(item.topic)
      )
    );
    const errors = window.coverage.sources
      .filter((s) => s.state === "failed")
      .map(({ providerId }) => ({ providerId, error: "Provider search failed" }));
    const allFailed =
      errors.length > 0 && window.coverage.sources.every((s) => s.state !== "complete");
    const providerCounts = params.providerForm
      ? Object.fromEntries(
          PROVIDERS.filter((id) => params.provider === null || id === params.provider).map((id) => [
            id,
            eligible.filter((item) => contentProviderForItem(item) === id).length,
          ])
        )
      : undefined;

    return {
      status: allFailed ? 502 : 200,
      body: {
        results,
        channels,
        coverage,
        ...(providerCounts ? { providerCounts } : {}),
        ...(errors.length ? { errors } : {}),
        ...(allFailed ? { error: "Provider search failed" } : {}),
      },
    };
  });
}
