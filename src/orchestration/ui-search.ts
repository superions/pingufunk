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
import {
  eligibleRenditionItem,
  renditionSelector,
  resolutionBucket,
  selectRenditions,
} from "@/lib/rendition-quality";
import { getRulesetsForTopic } from "@/matching/rulesets";
import type { ApiResultItem, UiNzbDownloads, UiSearchCoverage } from "@/types";
import { catalogueMetadata } from "@/lib/catalogue-metadata";
import type {
  UiRenditionDetail,
  UiSearchSortBy,
  UiSearchSortOrder,
} from "@/lib/ui-search-coverage";

interface UiSearchParams {
  q: string;
  limit: number;
  offset: number;
  type: "all" | "movie" | "series" | null;
  provider: SearchProviderId | null;
  providerForm: boolean;
  channelFilter: string;
  sortBy: UiSearchSortBy;
  sortOrder: UiSearchSortOrder;
}

type ParsedUiSearchParams =
  { ok: true; params: UiSearchParams } | { ok: false; status: number; error: string };

type BuildNzbPayloadFn = (item: ApiResultItem) => {
  nzbDownloads: UiNzbDownloads;
  nzbFingerprints: UiNzbDownloads;
};

const PROVIDERS = SEARCH_PROVIDER_IDS;
const SORT_BY_VALUES: readonly UiSearchSortBy[] = ["date", "duration", "title", "size"];
const SORT_ORDER_VALUES: readonly UiSearchSortOrder[] = ["asc", "desc"];
const MAX_QUERY_LENGTH = 256;
const MAX_CHANNEL_LENGTH = 64;
const MAX_GUI_RESULTS = 100;
const MAX_GUI_OFFSET = 900;
const SERIES_EPISODE_PATTERN =
  /\bS\d{1,3}\s*E\d{1,3}\b|\(S\d{1,3}\/E\d{1,3}\)|\b(?:Staffel|Folge|Episode|Teil)\s*\d{1,4}\b|\(\d{1,3}\/\d{1,3}\)/i;

export function parseUiSearchParams(params: URLSearchParams): ParsedUiSearchParams {
  const q = params.get("q")?.trim() ?? "";
  const rawLimit = params.get("limit") ?? "50";
  const rawOffset = params.get("offset") ?? "0";
  const type = params.get("type");
  const provider = params.get("provider");
  const rawProviders = params.get("providers");
  const rawChannel = params.get("channel");
  const rawSortBy = params.get("sortBy");
  const rawSortOrder = params.get("sortOrder");
  const channelFilter = rawChannel?.trim() ?? "";

  if (!q) {
    return { ok: false, status: 200, error: "Suchbegriff erforderlich." };
  }
  if (
    q.length > MAX_QUERY_LENGTH ||
    /[\x00-\x1f\x7f]/.test(params.get("q") ?? "") ||
    (rawChannel !== null &&
      (rawChannel.length > MAX_CHANNEL_LENGTH || /[\x00-\x1f\x7f]/.test(rawChannel))) ||
    [
      "q",
      "limit",
      "offset",
      "type",
      "provider",
      "providers",
      "channel",
      "sortBy",
      "sortOrder",
    ].some((key) => params.getAll(key).length > 1) ||
    !/^\d{1,3}$/.test(rawLimit) ||
    Number(rawLimit) < 1 ||
    Number(rawLimit) > MAX_GUI_RESULTS ||
    !/^\d{1,4}$/.test(rawOffset) ||
    Number(rawOffset) < 0 ||
    Number(rawOffset) > MAX_GUI_OFFSET ||
    (type !== null && !["all", "movie", "series"].includes(type)) ||
    (provider !== null && !PROVIDERS.includes(provider as SearchProviderId)) ||
    (rawProviders !== null && rawProviders !== "true" && rawProviders !== "false") ||
    (rawSortBy !== null && !SORT_BY_VALUES.includes(rawSortBy as UiSearchSortBy)) ||
    (rawSortOrder !== null && !SORT_ORDER_VALUES.includes(rawSortOrder as UiSearchSortOrder))
  ) {
    return { ok: false, status: 400, error: "Ungültige Suchparameter." };
  }

  return {
    ok: true,
    params: {
      q,
      limit: Number(rawLimit),
      offset: Number(rawOffset),
      type: type as "all" | "movie" | "series" | null,
      provider: provider as SearchProviderId | null,
      providerForm: rawProviders === "true" || provider !== null,
      channelFilter,
      sortBy: (rawSortBy as UiSearchSortBy | null) ?? "date",
      sortOrder: (rawSortOrder as UiSearchSortOrder | null) ?? "desc",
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

function slotTierName(selector: string): string {
  switch (selector) {
    case "hd":
      return "HD";
    case "sd":
      return "SD";
    case "low":
      return "Kompakt";
    default:
      return selector.toUpperCase();
  }
}

function buildRenditionDetails(
  item: ApiResultItem,
  storedRow: StoredEnrichmentRow | undefined
): Partial<Record<keyof UiNzbDownloads, UiRenditionDetail>> {
  const details: Partial<Record<keyof UiNzbDownloads, UiRenditionDetail>> = {};
  for (const rendition of selectRenditions(item, "all")) {
    const key = renditionSelector(rendition);
    if (details[key]) continue;
    const width =
      rendition.dimensions?.width ?? (key === "hd" ? (storedRow?.width ?? undefined) : undefined);
    const height =
      rendition.dimensions?.height ?? (key === "hd" ? (storedRow?.height ?? undefined) : undefined);
    const bucket =
      rendition.quality !== "UNKNOWN"
        ? rendition.quality
        : width && height
          ? resolutionBucket(width, height)
          : undefined;
    const tier = slotTierName(key);
    let label: string;
    if (bucket && bucket !== "UNKNOWN" && width && height) {
      label = `${bucket} ${tier} (${width}×${height})`;
    } else if (bucket && bucket !== "UNKNOWN") {
      label = `${bucket} ${tier}`;
    } else if (key === "hd") {
      label = "HD (höchste Qualität)";
    } else if (key === "sd") {
      label = "SD (Standard)";
    } else if (key === "low") {
      label = "Kompakt (niedrig)";
    } else {
      label = tier;
    }
    details[key] = {
      label,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(bucket && bucket !== "UNKNOWN" ? { resolution: bucket } : {}),
    };
  }
  return details;
}

function isLikelySeriesItem(
  item: ApiResultItem,
  category: CategoryType | undefined,
  minMovieDuration: number
): boolean {
  if (item.sourceRef) {
    return item.sourceRef.programme.kind === "series";
  }
  if (category === "tv") return true;
  if (category === "movie") return false;
  if (SERIES_EPISODE_PATTERN.test(item.title) || SERIES_EPISODE_PATTERN.test(item.topic)) {
    return true;
  }
  if (getRulesetsForTopic(item.topic).length > 0) {
    return true;
  }
  // When TMDB is unconfigured (`unknown`), exclude feature-length non-episodic items (>= minMovieDuration).
  const featureThreshold = Math.max(minMovieDuration, 3900);
  return item.duration > 0 && item.duration < featureThreshold;
}

function compareItems(
  a: ApiResultItem,
  b: ApiResultItem,
  sortBy: UiSearchSortBy,
  sortOrder: UiSearchSortOrder
): number {
  const dir = sortOrder === "asc" ? 1 : -1;
  const broadcastA = a.contentDates?.broadcastAt ?? a.filmlisteTimestamp;
  const broadcastB = b.contentDates?.broadcastAt ?? b.filmlisteTimestamp;
  let cmp = 0;
  switch (sortBy) {
    case "duration":
      cmp = a.duration - b.duration;
      break;
    case "size":
      cmp = a.size - b.size;
      break;
    case "title":
      cmp = a.title.localeCompare(b.title, "de");
      break;
    case "date":
    default:
      cmp = broadcastA - broadcastB;
      break;
  }
  if (cmp !== 0) return cmp * dir;
  return broadcastB - broadcastA || b.filmlisteTimestamp - a.filmlisteTimestamp;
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
  const geo = item.geo?.trim() || undefined;
  const renditionDetails = buildRenditionDetails(item, storedRow);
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
    ...(geo ? { geo } : {}),
    ...catalogueMetadata(item),
    ...(resolution ? { resolution } : {}),
    ...(subtitleLanguages ? { subtitleLanguages } : {}),
    ...(availableUntil ? { availableUntil } : {}),
    ...(Object.keys(renditionDetails).length > 0 ? { renditionDetails } : {}),
    category,
    ...(providerForm ? { providerId: contentProviderForItem(item) } : {}),
    ...buildNzb(item),
  };
}

/** Execute a Web-UI content search with enrichment hydration, language filtering, series/movie separation, sorting, pagination, and coverage tracking. */
export async function executeUiSearch(
  params: UiSearchParams,
  buildNzb: BuildNzbPayloadFn
): Promise<{ status: number; body: Record<string, unknown> }> {
  return withSettingsSnapshot(async () => {
    const requestBudget = new HttpRequestBudget();
    const minMovieDuration = await getMinDurationSeconds();
    const minDuration = params.type === "movie" ? minMovieDuration : 0;
    const fetchWindowLimit = Math.min(200, Math.max(100, params.offset + params.limit));
    const window = await queryContentWindow(
      [{ fields: ["topic", "title"], query: params.q }],
      fetchWindowLimit,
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
    const languageFiltered = selectLanguageVariants(
      eligiblePairs.map(({ item }) => item),
      await getConfiguredLanguagePolicy()
    );

    const allCategories =
      params.type === "series" || params.type === "movie"
        ? await getCategoriesForTopics([...new Set(languageFiltered.map((i) => i.topic))])
        : new Map<string, CategoryType>();

    const typeFiltered =
      params.type === "series"
        ? languageFiltered.filter((item) =>
            isLikelySeriesItem(item, allCategories.get(item.topic), minMovieDuration)
          )
        : params.type === "movie"
          ? languageFiltered.filter((item) => {
              if (item.sourceRef) return item.sourceRef.programme.kind === "movie";
              const cat = allCategories.get(item.topic);
              return cat !== "tv";
            })
          : languageFiltered;

    const usedSeriesHeuristic =
      params.type === "series" &&
      languageFiltered.length > 0 &&
      languageFiltered.every((item) => {
        const cat = allCategories.get(item.topic);
        return !cat || cat === "unknown";
      });

    const eligibleAll = [...typeFiltered].sort((a, b) =>
      compareItems(a, b, params.sortBy, params.sortOrder)
    );

    const channels = [
      ...new Set(eligibleAll.map((item) => item.channel.trim()).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b, "de"));
    const eligible = params.channelFilter
      ? eligibleAll.filter(
          (item) => item.channel.trim().toLowerCase() === params.channelFilter.toLowerCase()
        )
      : eligibleAll;

    const selected = eligible.slice(params.offset, params.offset + params.limit);
    const coverage: UiSearchCoverage = {
      ...window.coverage,
      eligibleCount: eligible.length,
      returnedCount: selected.length,
      resultLimitReached: eligible.length > params.offset + params.limit,
    };
    const categories =
      params.type === "series" || params.type === "movie"
        ? allCategories
        : await getCategoriesForTopics([...new Set(selected.map((i) => i.topic))]);
    const nowMs = Date.now();
    const results = selected.map((item) =>
      formatSearchResult(
        item,
        params.providerForm,
        arteVideoId(item.url_website) ? undefined : storedRowByEligible.get(item),
        nowMs,
        buildNzb,
        categories.get(item.topic)
      )
    );
    const errors = window.coverage.sources
      .filter((s) => s.state === "failed")
      .map(({ providerId }) => ({ providerId, error: "Anbieter-Suche fehlgeschlagen." }));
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
        offset: params.offset,
        totalEligible: eligible.length,
        ...(usedSeriesHeuristic
          ? {
              seriesFilterHint:
                "Serienfilter nutzt Episodenmuster, Rulesets und Laufzeit-Heuristik (ohne TMDB-Key).",
            }
          : {}),
        ...(providerCounts ? { providerCounts } : {}),
        ...(errors.length ? { errors } : {}),
        ...(allFailed ? { error: "Anbieter-Suche fehlgeschlagen." } : {}),
      },
    };
  });
}
