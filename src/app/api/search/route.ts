import { NextRequest, NextResponse } from "next/server";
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
import { enrichSourceAudio } from "@/sources/registry";
import { getStoredEnrichments, type StoredEnrichmentRow } from "@/sources/enrichment-store";
import { hydrateMultiSlotItemFromStore } from "@/sources/enrichment-renditions";
import { arteVideoId } from "@/sources/arte";
import { eligibleRenditionItem, resolutionBucket, selectRenditions } from "@/lib/rendition-quality";
import { createUiNzbDownloads, uiNzbFingerprints } from "@/protocol/ui-nzb";
import type { ApiResultItem, UiNzbDownloads, UiSearchCoverage } from "@/types";
import { recordDecision, withDecisionDiagnostics } from "@/lib/decision-diagnostics-runtime";
import { catalogueMetadata, type CatalogueMetadata } from "@/lib/catalogue-metadata";

export interface SearchResult extends CatalogueMetadata {
  id: string;
  channel: string;
  topic: string;
  title: string;
  description: string;
  timestamp: number;
  duration: number;
  size: number;
  url_video: string;
  url_video_hd: string;
  url_video_low: string;
  url_website: string;
  category?: CategoryType;
  providerId?: SearchProviderId;
  resolution?: string | null;
  subtitleLanguages?: string[];
  availableUntil?: string | null;
  nzbDownloads: UiNzbDownloads;
  nzbFingerprints: UiNzbDownloads;
}

const PROVIDERS = SEARCH_PROVIDER_IDS;
const MAX_QUERY_LENGTH = 256;
const MAX_CHANNEL_LENGTH = 64;
const MAX_GUI_RESULTS = 100;

const itemProvider = contentProviderForItem;

function itemSlotUrls(item: ApiResultItem): string[] {
  const urls = [item.url_video_hd, item.url_video, item.url_video_low];
  if (item.sourceRef || item.sourceProviderId === "youtube") {
    urls.push(item.url_website);
  }
  return urls.filter(Boolean);
}

function resolveAvailableUntilIso(
  item: ApiResultItem,
  storedRow: StoredEnrichmentRow | undefined,
  nowMs: number
): string | null {
  if (storedRow?.availableUntil) {
    const t = storedRow.availableUntil.getTime();
    if (Number.isFinite(t) && t > nowMs) return storedRow.availableUntil.toISOString();
  }
  if (
    item.sourceAvailability?.state === "declared_rights" &&
    item.sourceAvailability.endsAt !== null
  ) {
    const t = item.sourceAvailability.endsAt * 1000;
    if (Number.isFinite(t) && t > nowMs) return new Date(t).toISOString();
  }
  return null;
}

function resolveItemResolution(
  item: ApiResultItem,
  storedRow: StoredEnrichmentRow | undefined
): string | null {
  const dim = item.sourceVideoDimensions?.[0];
  const width = dim?.width ?? storedRow?.width ?? null;
  const height = dim?.height ?? storedRow?.height ?? null;
  if (!width || !height) return null;
  const bucket = resolutionBucket(width, height);
  return bucket && bucket !== "UNKNOWN" ? bucket : null;
}

function searchResult(
  item: ApiResultItem,
  hlsEnabled: boolean,
  providerForm: boolean,
  storedRow: StoredEnrichmentRow | undefined,
  nowMs: number,
  category?: CategoryType
): SearchResult {
  const defaultId = `${item.channel}-${item.topic}-${item.title}-${item.filmlisteTimestamp}`;
  const nzbDownloads = createUiNzbDownloads(item, hlsEnabled);
  const resolution = resolveItemResolution(item, storedRow);
  const availableUntil = resolveAvailableUntilIso(item, storedRow, nowMs);
  const subtitleLanguages =
    item.subtitleLanguages && item.subtitleLanguages.length > 0
      ? [...new Set(item.subtitleLanguages)]
      : item.subtitleLanguage
        ? [item.subtitleLanguage]
        : undefined;
  return {
    // The two shipped forms retain their IDs; neither source-row hashes nor
    // better rendition facts manufacture a new GUI identity.
    id: providerForm && itemProvider(item) === "srf" ? (item.id ?? defaultId) : defaultId,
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
    ...(providerForm ? { providerId: itemProvider(item) } : {}),
    nzbDownloads,
    nzbFingerprints: uiNzbFingerprints(nzbDownloads),
  };
}

export async function GET(request: NextRequest) {
  const { result, report } = await withDecisionDiagnostics(() => handleSearchRequest(request));
  result.headers.set("X-Pingufunk-Diagnostic-Id", report.correlationId);
  result.headers.set("Cache-Control", "no-store");
  // Same operation/read boundary, never a lookup of another caller's report.
  return NextResponse.json(
    { ...(await result.json()), diagnostics: report },
    {
      status: result.status,
      headers: result.headers,
    }
  );
}

async function handleSearchRequest(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const q = params.get("q")?.trim() ?? "";
  const rawLimit = params.get("limit") ?? "50";
  const type = params.get("type");
  const provider = params.get("provider");
  const rawProviders = params.get("providers");
  const rawChannel = params.get("channel");
  const channelFilter = rawChannel?.trim() ?? "";
  if (!q || q.length < 2) {
    recordDecision("request", "request_invalid", "conflicting");
    return NextResponse.json({ results: [], channels: [], error: "Query too short" });
  }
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
    recordDecision("request", "request_invalid", "conflicting");
    return NextResponse.json(
      { results: [], channels: [], error: "Invalid search parameters" },
      { status: 400 }
    );
  }
  try {
    return await withSettingsSnapshot(async () => {
      const limit = Number(rawLimit);
      // All selected sources and retries share the same attempts and wallclock.
      // Generic browsing never borrows the larger explicit TV identity budget.
      const requestBudget = new HttpRequestBudget();
      const hlsEnabled = true;
      const minDuration = type === "movie" ? await getMinDurationSeconds() : 0;
      const window = await queryContentWindow(
        [{ fields: ["topic", "title"], query: q }],
        100,
        { requestBudget, deferLanguageSelection: true },
        (provider as SearchProviderId | null) ?? undefined
      );
      // Eligibility precedes edition dedupe and the UI result limit. One HLS
      // slot cannot hide an independent MP4 slot or fill an absent HD slot.
      const arteSources = window.items.filter((item) => arteVideoId(item.url_website));
      const arteEditions = arteSources.length
        ? await enrichSourceAudio(arteSources, requestBudget)
        : new Map<ApiResultItem, ApiResultItem[]>();

      // Zero-latency read-only SourceEnrichment hydration (0 external calls).
      // ARTE items already received fresh edition facts above; exclude them from storedMap lookup.
      const lookupUrls: string[] = [];
      for (const item of window.items) {
        if (arteVideoId(item.url_website)) continue;
        for (const url of itemSlotUrls(item)) lookupUrls.push(url);
      }
      const storedMap =
        lookupUrls.length > 0
          ? await getStoredEnrichments(lookupUrls)
          : new Map<string, StoredEnrichmentRow>();

      const storedRowByItem = new Map<ApiResultItem, StoredEnrichmentRow>();
      const hydratedItems = window.items.flatMap((item) => {
        if (arteVideoId(item.url_website)) {
          return arteEditions.get(item) ?? [item];
        }
        const { hydrated, stored, unavailable } = hydrateMultiSlotItemFromStore(item, storedMap);
        if (unavailable) return [];
        if (stored) storedRowByItem.set(hydrated, stored);
        return [hydrated];
      });

      const broadcastSortKey = (item: ApiResultItem) =>
        item.contentDates?.broadcastAt ?? item.filmlisteTimestamp;
      const eligiblePairs = hydratedItems
        .map((hydrated) => ({
          item: eligibleRenditionItem(hydrated, hlsEnabled),
          storedRow: storedRowByItem.get(hydrated),
        }))
        .filter(
          ({ item }) =>
            item.duration >= minDuration && selectRenditions(item, "all", hlsEnabled).length > 0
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

      const channels = [
        ...new Set(eligibleAll.map((item) => item.channel.trim()).filter(Boolean)),
      ].sort((a, b) => a.localeCompare(b, "de"));

      const eligible = channelFilter
        ? eligibleAll.filter(
            (item) => item.channel.trim().toLowerCase() === channelFilter.toLowerCase()
          )
        : eligibleAll;

      const coverage: UiSearchCoverage = {
        ...window.coverage,
        eligibleCount: eligible.length,
        returnedCount: Math.min(limit, eligible.length),
        resultLimitReached: eligible.length > limit,
      };
      const selected = eligible.slice(0, limit);
      const categories = await getCategoriesForTopics([
        ...new Set(selected.map((item) => item.topic)),
      ]);
      const providerForm = rawProviders === "true" || provider !== null;
      const nowMs = Date.now();
      const results = selected.map((item) =>
        searchResult(
          item,
          hlsEnabled,
          providerForm,
          arteVideoId(item.url_website) ? undefined : storedRowByEligible.get(item),
          nowMs,
          categories.get(item.topic)
        )
      );
      const errors = window.coverage.sources
        .filter((source) => source.state === "failed")
        .map(({ providerId }) => ({ providerId, error: "Provider search failed" }));
      const allFailed =
        errors.length > 0 && window.coverage.sources.every((source) => source.state !== "complete");
      return NextResponse.json(
        {
          results,
          channels,
          coverage,
          ...(providerForm
            ? {
                providerCounts: Object.fromEntries(
                  PROVIDERS.filter((id) => provider === null || id === provider).map((id) => [
                    id,
                    eligible.filter((item) => itemProvider(item) === id).length,
                  ])
                ),
              }
            : {}),
          ...(errors.length ? { errors } : {}),
          ...(allFailed ? { error: "Provider search failed" } : {}),
        },
        { status: allFailed ? 502 : 200, headers: { "Cache-Control": "no-store" } }
      );
    });
  } catch {
    recordDecision("request", "request_failed", "unavailable");
    return NextResponse.json(
      { results: [], error: "Search temporarily unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
}
