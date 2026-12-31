"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DecisionDiagnosis } from "@/components/decision-diagnosis";
import { SearchCoverageNotice } from "@/components/search-coverage-notice";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { CardSkeleton } from "@/components/shared/skeletons";
import { useToast } from "@/components/shared/toast-provider";
import { UncertainEnqueue } from "@/components/uncertain-enqueue";
import { useOptionalSettings } from "@/contexts/settings-context";
import { useContentSearch } from "@/hooks/use-content-search";
import { enqueueUiNzb, UiEnqueueError, type UiEnqueueRequest } from "@/lib/ui-enqueue";
import type { UiSearchSortBy, UiSearchSortOrder } from "@/lib/ui-search-coverage";
import type { UiNzbDownloads } from "@/types";
import { SearchBatchBar, type BatchQualityChoice } from "./search-batch-bar";
import { SearchFilterBar } from "./search-filter-bar";
import { SearchResultCard } from "./search-result-card";
import type { ClientQualityFilters, SearchMediaType, SearchResult } from "./search-types";

const DEFAULT_CATEGORIES = ["sonarr", "radarr", "tv", "movies", "default"];
const QUICK_EXAMPLES = ["Tatort", "Terra X", "ARTE", "Sendung mit der Maus"];
const PAGE_LIMIT = 50;

function parseInitialMediaType(raw: string | null): SearchMediaType {
  if (raw === "movies" || raw === "movie") return "movie";
  if (raw === "series" || raw === "tv") return "series";
  return "all";
}

function defaultCategoryFor(result: SearchResult, mediaType: SearchMediaType): string {
  if (mediaType === "movie" || result.category === "movie") return "movies";
  if (mediaType === "series" || result.category === "tv") return "tv";
  return "default";
}

function pickBatchQuality(
  result: SearchResult,
  pref: BatchQualityChoice
): keyof UiNzbDownloads | undefined {
  const keys = Object.keys(result.nzbDownloads) as Array<keyof UiNzbDownloads>;
  if (keys.length === 0) return undefined;
  if (pref !== "best" && keys.includes(pref as keyof UiNzbDownloads)) {
    return pref as keyof UiNzbDownloads;
  }
  return keys[0];
}

export default function SearchPage() {
  const settingsCtx = useOptionalSettings();
  const { pushToast } = useToast();
  const [searchQuery, setSearchQuery] = useState("");
  const [mediaType, setMediaType] = useState<SearchMediaType>("all");
  const [selectedChannel, setSelectedChannel] = useState("");
  const [selectedProvider, setSelectedProvider] = useState("");
  const [sortKey, setSortKey] = useState<`${UiSearchSortBy}:${UiSearchSortOrder}`>("date:desc");
  const [qualityFilters, setQualityFilters] = useState<ClientQualityFilters>({
    hideSpecialEditions: false,
    hdOnly: false,
    minDurationMinutes: 0,
  });

  const {
    results: searchResults,
    channels,
    providerCounts,
    totalEligible,
    offset,
    writesEnabled,
    seriesFilterHint,
    isSearching,
    submittedQuery,
    error: searchError,
    coverage,
    diagnostics,
    search,
  } = useContentSearch<SearchResult>(mediaType, selectedChannel);

  const [selectedCategories, setSelectedCategories] = useState<Record<string, string>>({});
  const [renditions, setRenditions] = useState<Record<string, keyof UiNzbDownloads>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchCategory, setBatchCategory] = useState("default");
  const [batchQuality, setBatchQuality] = useState<BatchQualityChoice>("best");
  const [batchBusy, setBatchBusy] = useState(false);

  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadingIds, setDownloadingIds] = useState<Set<string>>(() => new Set());
  const [enqueuedIds, setEnqueuedIds] = useState<Set<string>>(() => new Set());
  const [uncertain, setUncertain] = useState<{ id: string; request: UiEnqueueRequest } | null>(
    null
  );
  const initializedFromUrl = useRef(false);

  // Lightweight categories read from SettingsContext (no `/api/downloads` + `statfs` call!).
  const availableCategories = useMemo(() => {
    const raw = settingsCtx?.settings?.["download.categories"];
    if (!raw) return DEFAULT_CATEGORIES;
    const parsed = raw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    return parsed.length > 0 ? [...new Set([...parsed, "default"])] : DEFAULT_CATEGORIES;
  }, [settingsCtx?.settings]);

  const [sortBy, sortOrder] = sortKey.split(":") as [UiSearchSortBy, UiSearchSortOrder];

  const runSearch = (
    query: string,
    overrides?: {
      type?: SearchMediaType;
      channel?: string;
      provider?: string;
      sort?: `${UiSearchSortBy}:${UiSearchSortOrder}`;
      offset?: number;
    }
  ) => {
    const effectiveSort = overrides?.sort ?? sortKey;
    const [sb, so] = effectiveSort.split(":") as [UiSearchSortBy, UiSearchSortOrder];
    setSelectedIds(new Set());
    return search(query, {
      type: overrides?.type ?? mediaType,
      channel: overrides?.channel ?? selectedChannel,
      provider: overrides?.provider ?? selectedProvider,
      sortBy: sb,
      sortOrder: so,
      offset: overrides?.offset ?? 0,
      limit: PAGE_LIMIT,
    });
  };

  useEffect(() => {
    if (initializedFromUrl.current || typeof window === "undefined") return;
    initializedFromUrl.current = true;
    const params = new URLSearchParams(window.location.search);
    const initialType = parseInitialMediaType(params.get("type"));
    const initialChannel = params.get("channel")?.trim() ?? "";
    const initialProvider = params.get("provider")?.trim() ?? "";
    setMediaType(initialType);
    setSelectedChannel(initialChannel);
    setSelectedProvider(initialProvider);
    const initial = params.get("q")?.trim();
    if (initial && initial.length >= 1) {
      setSearchQuery(initial);
      void search(initial, {
        type: initialType,
        channel: initialChannel,
        provider: initialProvider,
        limit: PAGE_LIMIT,
      });
    }
  }, [search]);

  const syncUrlParam = (key: string, value: string | null) => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
    window.history.replaceState({}, "", `${url.pathname}${url.search}`);
  };

  const visibleResults = useMemo(() => {
    const minSec = qualityFilters.minDurationMinutes * 60;
    return searchResults.filter((item) => {
      if (
        qualityFilters.hideSpecialEditions &&
        (item.audioDescription || item.signLanguage || item.originalVersion)
      ) {
        return false;
      }
      if (qualityFilters.hdOnly && !item.url_video_hd && !item.nzbDownloads.hd) {
        return false;
      }
      if (minSec > 0 && item.duration < minSec) {
        return false;
      }
      return true;
    });
  }, [searchResults, qualityFilters]);

  const submitDownload = async (id: string, request: UiEnqueueRequest, newIntent = false) => {
    setDownloadError(null);
    setDownloadingIds((prev) => new Set(prev).add(id));
    try {
      await enqueueUiNzb(request, newIntent);
      setUncertain(null);
      setEnqueuedIds((prev) => new Set(prev).add(id));
      pushToast({ title: "Download wurde in die Warteschlange eingereiht.", variant: "success" });
    } catch (error) {
      const msg =
        error instanceof UiEnqueueError ? error.message : "Auftrag nicht bestätigt. Queue prüfen.";
      // Deterministic failures (400/403/503 maintenance) never open the misleading UncertainEnqueue modal.
      if (!(error instanceof UiEnqueueError) || error.uncertain) {
        setUncertain({ id, request });
      } else {
        setUncertain(null);
      }
      setDownloadError(msg);
      pushToast({ title: msg, variant: "error" });
    } finally {
      setDownloadingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const handleDownload = async (result: SearchResult) => {
    const keys = Object.keys(result.nzbDownloads) as Array<keyof UiNzbDownloads>;
    const quality =
      renditions[result.id] && keys.includes(renditions[result.id])
        ? renditions[result.id]
        : keys[0];
    if (!quality) return;
    const nzb = result.nzbDownloads[quality];
    if (!nzb) return;
    const category = selectedCategories[result.id] ?? defaultCategoryFor(result, mediaType);
    await submitDownload(result.id, {
      nzb,
      fingerprint: result.nzbFingerprints?.[quality] ?? "",
      category,
    });
  };

  const handleBatchEnqueue = async () => {
    if (batchBusy || !writesEnabled) return;
    const chosen = visibleResults.filter((item) => selectedIds.has(item.id));
    if (chosen.length === 0) return;
    setBatchBusy(true);
    let succeeded = 0;
    let failed = 0;
    for (const item of chosen) {
      const quality = pickBatchQuality(item, batchQuality);
      const nzb = quality ? item.nzbDownloads[quality] : undefined;
      const fingerprint = quality ? (item.nzbFingerprints?.[quality] ?? "") : "";
      if (!nzb || !fingerprint) {
        failed++;
        continue;
      }
      try {
        await enqueueUiNzb({ nzb, fingerprint, category: batchCategory });
        setEnqueuedIds((prev) => new Set(prev).add(item.id));
        succeeded++;
      } catch {
        failed++;
      }
    }
    setBatchBusy(false);
    setSelectedIds(new Set());
    pushToast({
      title:
        failed === 0
          ? `${succeeded} Downloads in „${batchCategory}“ eingereiht.`
          : `${succeeded} eingereiht, ${failed} fehlgeschlagen.`,
      variant: failed === 0 ? "success" : "warning",
    });
  };

  const allVisibleSelected =
    visibleResults.length > 0 && visibleResults.every((item) => selectedIds.has(item.id));
  const hasPrevPage = offset > 0;
  const hasNextPage = offset + searchResults.length < totalEligible;

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-5">
      <PageHeader
        title="Suche"
        description="Durchsuche den lokalen Mediathek-Katalog, SRF und YouTube-Quellen mit direktem Batch-Download"
      />

      <SearchFilterBar
        searchQuery={searchQuery}
        mediaType={mediaType}
        selectedProvider={selectedProvider}
        selectedChannel={selectedChannel}
        sortKey={sortKey}
        channels={channels}
        providerCounts={providerCounts}
        qualityFilters={qualityFilters}
        seriesFilterHint={seriesFilterHint}
        isSearching={isSearching}
        onQueryChange={setSearchQuery}
        onSubmit={() => {
          setDownloadError(null);
          syncUrlParam("q", searchQuery.trim() || null);
          void runSearch(searchQuery, { offset: 0 });
        }}
        onMediaTypeChange={(next) => {
          setMediaType(next);
          syncUrlParam("type", next === "movie" ? "movies" : next === "series" ? "series" : null);
          if (searchQuery.trim().length >= 1)
            void runSearch(searchQuery, { type: next, offset: 0 });
        }}
        onProviderChange={(next) => {
          setSelectedProvider(next);
          syncUrlParam("provider", next || null);
          if ((submittedQuery || searchQuery).trim().length >= 1) {
            void runSearch(submittedQuery || searchQuery, { provider: next, offset: 0 });
          }
        }}
        onChannelChange={(next) => {
          setSelectedChannel(next);
          syncUrlParam("channel", next || null);
          if ((submittedQuery || searchQuery).trim().length >= 1) {
            void runSearch(submittedQuery || searchQuery, { channel: next, offset: 0 });
          }
        }}
        onSortChange={(next) => {
          setSortKey(next);
          if ((submittedQuery || searchQuery).trim().length >= 1) {
            void runSearch(submittedQuery || searchQuery, { sort: next, offset: 0 });
          }
        }}
        onQualityFiltersChange={setQualityFilters}
      />

      {searchError && (
        <p role="alert" className="text-sm text-status-error">
          {searchError}
        </p>
      )}
      {downloadError && (
        <p role="alert" className="text-sm text-status-error">
          {downloadError}
        </p>
      )}
      {uncertain && (
        <UncertainEnqueue
          busy={downloadingIds.has(uncertain.id)}
          retry={() => void submitDownload(uncertain.id, uncertain.request, false)}
          startNew={() => void submitDownload(uncertain.id, uncertain.request, true)}
        />
      )}

      {coverage && <SearchCoverageNotice coverage={coverage} />}
      {diagnostics && <DecisionDiagnosis report={diagnostics} />}

      {!submittedQuery && !isSearching && (
        <EmptyState
          icon={<Search className="h-5 w-5" />}
          title="Suche starten"
          description="Gib einen Sendungs-, Film- oder Kurztitel (auch 1 Zeichen wie „M“) ein oder wähle ein Beispiel:"
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {QUICK_EXAMPLES.map((example) => (
                <Button
                  key={example}
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setSearchQuery(example);
                    syncUrlParam("q", example);
                    void runSearch(example, { offset: 0 });
                  }}
                >
                  {example}
                </Button>
              ))}
            </div>
          }
        />
      )}

      {isSearching && <CardSkeleton count={4} />}

      {submittedQuery && !isSearching && visibleResults.length === 0 && !searchError && (
        <EmptyState
          icon={<Search className="h-5 w-5" />}
          title={`Keine Ergebnisse für „${submittedQuery}“`}
          description={
            searchResults.length > 0
              ? "Alle Treffer wurden durch die lokalen Fassungs-/Qualitätsfilter ausgeblendet."
              : selectedChannel
                ? `Keine passenden Einträge auf Sender „${selectedChannel}“ gefunden.`
                : "Versuche einen anderen Begriff oder wechsle den Medientyp."
          }
        />
      )}

      {!isSearching && visibleResults.length > 0 && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
            <span>
              Zeige {offset + 1}–{offset + visibleResults.length} von {totalEligible} Treffern für „
              {submittedQuery}“{selectedChannel ? ` · Sender: ${selectedChannel}` : ""}
              {sortBy !== "date" || sortOrder !== "desc" ? ` · sortiert` : ""}
            </span>
            {(hasPrevPage || hasNextPage) && (
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!hasPrevPage}
                  onClick={() =>
                    void runSearch(submittedQuery, { offset: Math.max(0, offset - PAGE_LIMIT) })
                  }
                >
                  Zurück
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!hasNextPage}
                  onClick={() => void runSearch(submittedQuery, { offset: offset + PAGE_LIMIT })}
                >
                  Weiter
                </Button>
              </div>
            )}
          </div>

          <SearchBatchBar
            selectedCount={selectedIds.size}
            totalVisibleCount={visibleResults.length}
            allVisibleSelected={allVisibleSelected}
            categories={availableCategories}
            batchCategory={batchCategory}
            batchQuality={batchQuality}
            writesEnabled={writesEnabled}
            busy={batchBusy}
            onToggleSelectAll={() =>
              setSelectedIds(
                allVisibleSelected ? new Set() : new Set(visibleResults.map((item) => item.id))
              )
            }
            onBatchCategoryChange={setBatchCategory}
            onBatchQualityChange={setBatchQuality}
            onBatchEnqueue={() => void handleBatchEnqueue()}
            onClearSelection={() => setSelectedIds(new Set())}
          />

          {visibleResults.map((result) => {
            const renditionKeys = Object.keys(result.nzbDownloads) as Array<keyof UiNzbDownloads>;
            const selectedKey =
              renditions[result.id] && renditionKeys.includes(renditions[result.id])
                ? renditions[result.id]
                : renditionKeys[0];
            const selectedCategory =
              selectedCategories[result.id] ?? defaultCategoryFor(result, mediaType);
            const categoryOptions = availableCategories.includes(selectedCategory)
              ? availableCategories
              : [...availableCategories, selectedCategory];

            return (
              <SearchResultCard
                key={result.id}
                result={result}
                selected={selectedIds.has(result.id)}
                enqueued={enqueuedIds.has(result.id)}
                isDownloading={downloadingIds.has(result.id)}
                writesEnabled={writesEnabled}
                selectedCategory={selectedCategory}
                categoryOptions={categoryOptions}
                selectedQuality={selectedKey}
                renditionKeys={renditionKeys}
                onToggleSelect={() =>
                  setSelectedIds((prev) => {
                    const next = new Set(prev);
                    if (next.has(result.id)) next.delete(result.id);
                    else next.add(result.id);
                    return next;
                  })
                }
                onCategoryChange={(cat) =>
                  setSelectedCategories((prev) => ({ ...prev, [result.id]: cat }))
                }
                onQualityChange={(q) => setRenditions((prev) => ({ ...prev, [result.id]: q }))}
                onDownload={() => void handleDownload(result)}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
