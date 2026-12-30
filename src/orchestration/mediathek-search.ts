import {
  MEDIATHEK_VIEW_MAX_PAGE_SIZE,
  queryMediathekView,
  type MediathekQueryField,
  type MediathekQueryOptions,
} from "@/lib/mediathek-client";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { getSetting } from "@/lib/settings";
import { isSrfEnabled, resolveArteSeriesEditions, searchSrfItems } from "@/sources/registry";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { triggerDemandEnrichment } from "@/lib/demand-enrichment-hook";
import { logger, describeError } from "@/lib/logger";
import { getCatalogueStore } from "@/catalogue/store";
import { catalogueEntryToApiItem } from "@/catalogue/types";
import type { ApiResultItem } from "@/types";
import type { ContentSearchAdapter, ContentSearchWindow, SearchProviderId } from "@/types/provider";

const MAX_COLD_START_CANDIDATES = 5000;
const PROVIDER_IDS = ["mediathekview", "orf", "srf"] as const;
const ORF_CHANNELS = ["ORF", "ORF 1", "ORF 2", "ORF III", "ORF SPORT+"];

/**
 * Cold-start fallback to mediathekviewweb.de/api/query ONLY while local CatalogueStore has 0 items.
 * Once the local Filmliste catalogue is populated, searches never call mediathekviewweb.de.
 */
async function queryColdStartMediathekView(
  queries: MediathekQueryField[],
  requestedSize: number,
  options: MediathekQueryOptions
): Promise<{ items: ApiResultItem[]; limited: boolean } | null> {
  if (requestedSize <= 0) return { items: [], limited: false };

  const candidates: ApiResultItem[] = [];
  const pages = options.maxCandidatePages;
  if (pages !== undefined && (!Number.isSafeInteger(pages) || pages < 1 || pages > 5))
    throw new Error("Invalid candidate window");
  const candidateLimit = Math.min(
    MAX_COLD_START_CANDIDATES,
    (pages ?? 5) * MEDIATHEK_VIEW_MAX_PAGE_SIZE
  );
  for (let offset = 0; offset < candidateLimit; offset += MEDIATHEK_VIEW_MAX_PAGE_SIZE) {
    const pageSize = Math.min(MEDIATHEK_VIEW_MAX_PAGE_SIZE, candidateLimit - offset);
    const page = await queryMediathekView(queries, pageSize, { ...options, offset });
    if (page === null || page.length > pageSize) {
      recordDecision("catalogue", offset > 0 ? "followup_failed" : "source_failed", "unavailable");
      return null;
    }

    candidates.push(...page);
    if (page.length < pageSize) return { items: candidates, limited: false };
  }

  return { items: candidates, limited: true };
}

async function queryLocalCatalogueIfReady(
  queries: MediathekQueryField[],
  size: number,
  options: MediathekQueryOptions,
  mvEnabled: boolean,
  orfEnabled: boolean
): Promise<{ items: ApiResultItem[]; limited: boolean } | null> {
  if (size <= 0) return { items: [], limited: false };
  try {
    const store = getCatalogueStore();
    const status = await store.status();
    if (status.itemCount === 0) return null;

    const pages = options.maxCandidatePages;
    if (pages !== undefined && (!Number.isSafeInteger(pages) || pages < 1 || pages > 5)) {
      throw new Error("Invalid candidate window");
    }
    const requestedCap =
      pages !== undefined
        ? Math.min(MAX_COLD_START_CANDIDATES, pages * MEDIATHEK_VIEW_MAX_PAGE_SIZE)
        : size;
    const effectiveLimit = Math.max(1, Math.min(requestedCap, 10_000));
    const fetchLimit = Math.min(effectiveLimit + 1, 10_000);
    const entries = await store.search({
      queries,
      limit: fetchLimit,
      offset: options.offset ?? 0,
      // Local Filmliste full sync assigns one shared header timestamp to all ~600k rows;
      // default to indexed per-item `broadcastAt` unless the caller explicitly requests `catalogueUpdatedAt`.
      sortBy:
        options.sortBy === "filmlisteTimestamp" || options.sortBy === "catalogueUpdatedAt"
          ? "catalogueUpdatedAt"
          : "broadcastAt",
      sortOrder: options.sortOrder,
      future: options.future ?? true,
      ...(!mvEnabled && orfEnabled
        ? { channels: ORF_CHANNELS }
        : mvEnabled && !orfEnabled
          ? { excludeChannels: ORF_CHANNELS }
          : {}),
    });
    const limited = entries.length > effectiveLimit;
    const sliced = limited ? entries.slice(0, effectiveLimit) : entries;
    const items = sliced
      .map(catalogueEntryToApiItem)
      .filter((item) => (/^ORF\b/i.test(item.channel) ? orfEnabled : mvEnabled));
    // Non-blocking Priority 1 demand trigger for unenriched local hits.
    triggerDemandEnrichment(items.slice(0, 32));
    return { items, limited };
  } catch (error) {
    logger.warn("CatalogueSearch", "Local catalogue read failed; falling back to cold-start API", {
      ...describeError(error),
    });
    return null;
  }
}

async function searchWindow(
  queries: MediathekQueryField[],
  size: number,
  options: MediathekQueryOptions = {},
  providerId?: SearchProviderId
): Promise<ContentSearchWindow> {
  if (providerId !== undefined && !PROVIDER_IDS.some((id) => id === providerId))
    throw new Error("Unknown content source");
  const scope = providerId ? [providerId] : undefined;
  const [mvSetting, orfSetting] = await Promise.all([
    getSetting("provider.mediathekview.enabled"),
    getSetting("provider.orf.enabled"),
  ]);
  const mvEnabled = (!scope || scope.includes("mediathekview")) && mvSetting !== "false";
  const orfEnabled = (!scope || scope.includes("orf")) && orfSetting === "true";
  const srfEnabled = (!scope || scope.includes("srf")) && (await isSrfEnabled());

  const deadlineAt = options.deadlineAt;
  try {
    const indexedPromise =
      mvEnabled || orfEnabled
        ? (async () => {
            const local = await queryLocalCatalogueIfReady(
              queries,
              size,
              options,
              mvEnabled,
              orfEnabled
            );
            if (local !== null) return local;
            return queryColdStartMediathekView(
              !mvEnabled && orfEnabled
                ? [...queries, { fields: ["channel"], query: "ORF" }]
                : queries,
              size,
              { ...options, deadlineAt }
            );
          })()
        : Promise.resolve({ items: [], limited: false });

    const srfQueryClauses = queries
      .filter((q) => q.fields.includes("topic") || q.fields.includes("title"))
      .map((q) => q.query.trim())
      .filter(Boolean);
    const [indexedResult, swissResult] = await Promise.allSettled([
      indexedPromise,
      srfEnabled && size > 0
        ? searchSrfItems({
            query: srfQueryClauses[0] ?? "",
            ...(srfQueryClauses.length > 1 ? { queries: srfQueryClauses } : {}),
            limit: Math.min(size, 100),
            offset: options.offset,
            requestBudget: options.requestBudget,
            deadlineAt,
          })
        : Promise.resolve([]),
    ]);

    const indexed = indexedResult.status === "fulfilled" ? indexedResult.value : null;
    const swiss = swissResult.status === "fulfilled" ? swissResult.value : null;
    const sources: ContentSearchWindow["coverage"]["sources"] = PROVIDER_IDS.filter(
      (id) => !scope || scope.includes(id)
    ).map((id) => {
      const enabled = id === "mediathekview" ? mvEnabled : id === "orf" ? orfEnabled : srfEnabled;
      const candidates =
        id === "srf"
          ? swiss
          : indexed?.items.filter((item) => /^ORF\b/i.test(item.channel) === (id === "orf"));
      return {
        providerId: id,
        state: !enabled
          ? "disabled"
          : candidates === null || candidates === undefined
            ? "failed"
            : "complete",
        candidateCount: enabled ? (candidates?.length ?? 0) : 0,
      };
    });

    const items = (indexed?.items ?? []).filter((item) =>
      /^ORF\b/i.test(item.channel) ? orfEnabled : mvEnabled
    );
    for (const converted of swiss ?? []) {
      if (
        queries.every(({ fields, query }) =>
          fields.some((field) =>
            String(converted[field as keyof ApiResultItem] ?? "")
              .toLowerCase()
              .includes(query.toLowerCase())
          )
        )
      )
        items.push(converted);
    }

    const editions = options.arteSeries
      ? await resolveArteSeriesEditions(
          items,
          options.arteSeries,
          options.requestBudget ?? new HttpRequestBudget()
        )
      : items;
    const complete = sources.every((source) => source.state !== "failed") && editions !== null;
    const coreFailed = sources.some(
      (source) => source.state === "failed" && source.providerId !== "srf"
    );
    const baseComplete =
      complete ||
      (editions !== null && !coreFailed && sources.some((source) => source.state === "complete"));
    for (const source of sources) {
      if (source.state === "failed") recordDecision("catalogue", "source_failed", "unavailable");
      else if (source.state === "complete")
        recordDecision(
          "catalogue",
          source.candidateCount ? "catalogue_candidates" : "catalogue_empty",
          "proven",
          source.candidateCount || 1
        );
    }
    if (sources.every((source) => source.state === "disabled"))
      recordDecision("catalogue", "sources_disabled", "not_required");
    if (indexed?.limited || (srfEnabled && size > 0 && (swiss?.length ?? 0) >= Math.min(size, 100)))
      recordDecision("catalogue", "window_limited", "missing");

    return {
      items: editions ?? [],
      coverage: {
        complete,
        ...(!complete ? { baseComplete } : {}),
        candidateWindowLimited:
          indexed?.limited === true ||
          (srfEnabled && size > 0 && (swiss?.length ?? 0) >= Math.min(size, 100)),
        sources,
      },
    };
  } catch (error) {
    logger.error("CatalogueSearch", "Provider search failed", { ...describeError(error) });
    throw new Error("Content source unavailable");
  }
}

export const mediathekSearchAdapter: ContentSearchAdapter = {
  providerIds: PROVIDER_IDS,
  cacheSettingKeys: [
    "provider.mediathekview.enabled",
    "provider.orf.enabled",
    "provider.srf.enabled",
    "api.srgssr.consumerKey",
    "api.srgssr.consumerSecret",
  ],
  rssWindowAttempts: 6,
  providerForItem(item: ApiResultItem): SearchProviderId {
    if (item.sourceProviderId === "srf") return "srf";
    return /^ORF\b/i.test(item.channel) ? "orf" : "mediathekview";
  },
  searchWindow,
};
