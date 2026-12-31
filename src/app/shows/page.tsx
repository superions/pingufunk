"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Link from "next/link";
import { Database, ExternalLink, RefreshCw, Search, Tv } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { TableSkeleton } from "@/components/shared/skeletons";
import { useToast } from "@/components/shared/toast-provider";
import { useLocale } from "@/contexts/locale-context";
import { apiFetch } from "@/lib/api-client";
import { enqueueUiNzb, UiEnqueueError } from "@/lib/ui-enqueue";
import type {
  AvailabilityEnqueueCandidate,
  InventoryAvailabilityResponse,
  WantedMovieAvailability,
  WantedSeriesAvailability,
} from "@/orchestration/availability";
import {
  ShowsToolbar,
  type AvailabilityFilter,
  type InventorySortKey,
  type MediaKindFilter,
} from "./shows-toolbar";
import { WantedMoviesTable } from "./wanted-movies-table";
import { WantedSeriesTable } from "./wanted-series-table";

interface Show {
  id: number;
  name: string;
  germanName: string | null;
  slug: string | null;
  overview: string | null;
  firstAired: string | null;
  cachedAt: string;
  expiresAt: string;
  _count: { episodes: number };
}

function compareExpiry(a: string | null, b: string | null): number {
  const ta = a ? Date.parse(a) : Number.MAX_SAFE_INTEGER;
  const tb = b ? Date.parse(b) : Number.MAX_SAFE_INTEGER;
  return ta - tb;
}

function sortSeries(items: WantedSeriesAvailability[], sortBy: InventorySortKey) {
  return [...items].sort((a, b) => {
    if (sortBy === "missing") {
      return b.missingEpisodeCount - a.missingEpisodeCount || a.title.localeCompare(b.title, "de");
    }
    if (sortBy === "title") return a.title.localeCompare(b.title, "de");
    return (
      compareExpiry(a.earliestAvailableUntil, b.earliestAvailableUntil) ||
      a.title.localeCompare(b.title, "de")
    );
  });
}

function sortMovies(items: WantedMovieAvailability[], sortBy: InventorySortKey) {
  return [...items].sort((a, b) => {
    if (sortBy === "year") {
      return (b.year ?? 0) - (a.year ?? 0) || a.title.localeCompare(b.title, "de");
    }
    if (sortBy === "title") return a.title.localeCompare(b.title, "de");
    return (
      compareExpiry(a.earliestAvailableUntil, b.earliestAvailableUntil) ||
      a.title.localeCompare(b.title, "de")
    );
  });
}

function syncUrlQuery(params: Record<string, string | null>): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    for (const [k, v] of Object.entries(params)) {
      if (v) url.searchParams.set(k, v);
      else url.searchParams.delete(k);
    }
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  } catch {
    /* Ignore history restrictions in synthetic test environments. */
  }
}

export default function ShowsPage() {
  const { t } = useLocale();
  const { pushToast } = useToast();
  const [activeTab, setActiveTab] = useState<"wanted" | "shows">("wanted");
  const [shows, setShows] = useState<Show[]>([]);
  const [showsLoaded, setShowsLoaded] = useState(false);
  const [isLoadingShows, setIsLoadingShows] = useState(false);
  const [showsSearchQuery, setShowsSearchQuery] = useState("");
  const [showsError, setShowsError] = useState<string | null>(null);

  const [inventory, setInventory] = useState<InventoryAvailabilityResponse | null>(null);
  const [isLoadingInventory, setIsLoadingInventory] = useState(true);
  const [inventoryError, setInventoryError] = useState<string | null>(null);
  const [availabilityFilter, setAvailabilityFilter] = useState<AvailabilityFilter>("all");
  const [kindFilter, setKindFilter] = useState<MediaKindFilter>("all");
  const [sortBy, setSortBy] = useState<InventorySortKey>("expiry");
  const [cutoffOnly, setCutoffOnly] = useState(false);
  const [wantedSearch, setWantedSearch] = useState("");
  const [senderFilter, setSenderFilter] = useState("");
  const [querySynced, setQuerySynced] = useState(false);

  const [syncingArr, setSyncingArr] = useState(false);
  const [syncingCat, setSyncingCat] = useState(false);
  const [enqueuingKeys, setEnqueuingKeys] = useState<Set<string>>(() => new Set());
  const [enqueuedKeys, setEnqueuedKeys] = useState<Set<string>>(() => new Set());

  const showsAbortRef = useRef<AbortController | null>(null);
  const showsGenerationRef = useRef(0);
  const inventoryAbortRef = useRef<AbortController | null>(null);
  const inventoryGenerationRef = useRef(0);

  // Post-mount URL hydration keeps SSR & initial client HTML 100% identical.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get("tab");
    if (tab === "shows") setActiveTab("shows");
    const avail = params.get("availability");
    if (params.get("expiring")) setAvailabilityFilter("expiring");
    else if (
      avail === "available" ||
      avail === "match_blocked" ||
      avail === "not_found" ||
      avail === "expiring"
    ) {
      setAvailabilityFilter(avail);
    }
    const kind = params.get("kind");
    if (kind === "series" || kind === "movies") setKindFilter(kind);
    const sort = params.get("sort");
    if (sort === "expiry" || sort === "missing" || sort === "title" || sort === "year") {
      setSortBy(sort);
    }
    if (params.get("cutoff") === "1") setCutoffOnly(true);
    const q = params.get("q");
    if (q) setWantedSearch(q);
    const sender = params.get("sender");
    if (sender) setSenderFilter(sender);
    setQuerySynced(true);
  }, []);

  useEffect(() => {
    if (!querySynced) return;
    syncUrlQuery({
      tab: activeTab === "shows" ? "shows" : null,
      availability: availabilityFilter !== "all" ? availabilityFilter : null,
      kind: kindFilter !== "all" ? kindFilter : null,
      sort: sortBy !== "expiry" ? sortBy : null,
      cutoff: cutoffOnly ? "1" : null,
      q: wantedSearch.trim() || null,
      sender: senderFilter || null,
      expiring: null,
    });
  }, [
    querySynced,
    activeTab,
    availabilityFilter,
    kindFilter,
    sortBy,
    cutoffOnly,
    wantedSearch,
    senderFilter,
  ]);

  const fetchShows = useCallback(async () => {
    showsAbortRef.current?.abort();
    const controller = new AbortController();
    showsAbortRef.current = controller;
    const generation = ++showsGenerationRef.current;

    setIsLoadingShows(true);
    setShowsError(null);
    try {
      const data = await apiFetch<unknown>("/api/shows", { signal: controller.signal });
      if (generation !== showsGenerationRef.current || controller.signal.aborted) return;
      setShows(Array.isArray(data) ? data : []);
      setShowsLoaded(true);
    } catch (error) {
      if (
        (error instanceof Error && error.name === "AbortError") ||
        generation !== showsGenerationRef.current
      ) {
        return;
      }
      setShowsError(
        "Die gespeicherten Shows konnten nicht geladen werden. Bitte erneut versuchen."
      );
    } finally {
      if (generation === showsGenerationRef.current) setIsLoadingShows(false);
    }
  }, []);

  const fetchInventory = useCallback(
    async (avail = availabilityFilter, kind = kindFilter, cutoff = cutoffOnly) => {
      inventoryAbortRef.current?.abort();
      const controller = new AbortController();
      inventoryAbortRef.current = controller;
      const generation = ++inventoryGenerationRef.current;

      setIsLoadingInventory(true);
      setInventoryError(null);
      try {
        const params = new URLSearchParams({
          type: kind,
          availability: avail === "expiring" ? "available" : avail,
        });
        if (avail === "expiring") params.set("expiringWithinDays", "7");
        if (cutoff) params.set("cutoffUnmet", "1");
        const data = await apiFetch<InventoryAvailabilityResponse>(
          `/api/inventory?${params.toString()}`,
          { signal: controller.signal }
        );
        if (generation !== inventoryGenerationRef.current || controller.signal.aborted) return;
        setInventory(data);
      } catch (error) {
        if (
          (error instanceof Error && error.name === "AbortError") ||
          generation !== inventoryGenerationRef.current
        ) {
          return;
        }
        setInventoryError("Der gesuchte Arr-Bestand konnte nicht geladen werden.");
      } finally {
        if (generation === inventoryGenerationRef.current) setIsLoadingInventory(false);
      }
    },
    [availabilityFilter, kindFilter, cutoffOnly]
  );

  useEffect(() => {
    return () => {
      showsAbortRef.current?.abort();
      inventoryAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!querySynced) return;
    void fetchInventory(availabilityFilter, kindFilter, cutoffOnly);
  }, [querySynced, availabilityFilter, kindFilter, cutoffOnly, fetchInventory]);

  // Lazy-load Tab 2 (/api/shows) only when the user actually opens it.
  useEffect(() => {
    if (activeTab === "shows" && !showsLoaded && !isLoadingShows) {
      void fetchShows();
    }
  }, [activeTab, showsLoaded, isLoadingShows, fetchShows]);

  const writesEnabled = inventory?.writesEnabled !== false;

  const handleSyncArr = async () => {
    setSyncingArr(true);
    try {
      await apiFetch("/api/inventory/sync", { method: "POST" });
      pushToast({ title: "Sonarr-/Radarr-Bestand synchronisiert.", variant: "success" });
      await fetchInventory(availabilityFilter, kindFilter, cutoffOnly);
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : "Arr-Synchronisation fehlgeschlagen.",
        variant: "error",
      });
    } finally {
      setSyncingArr(false);
    }
  };

  const handleSyncCatalogue = async () => {
    setSyncingCat(true);
    try {
      await apiFetch("/api/catalogue/sync", { method: "POST", body: { mode: "diff" } });
      pushToast({ title: "Mediathek-Katalog aktualisiert.", variant: "success" });
      await fetchInventory(availabilityFilter, kindFilter, cutoffOnly);
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : "Katalog-Synchronisation fehlgeschlagen.",
        variant: "error",
      });
    } finally {
      setSyncingCat(false);
    }
  };

  const handleDirectEnqueue = async (
    key: string,
    candidate: AvailabilityEnqueueCandidate,
    category: string
  ) => {
    setEnqueuingKeys((prev) => new Set(prev).add(key));
    try {
      await enqueueUiNzb({
        nzb: candidate.nzb,
        fingerprint: candidate.fingerprint,
        category,
      });
      setEnqueuedKeys((prev) => new Set(prev).add(key));
      pushToast({
        title: "Download eingereiht",
        description: `${candidate.title} (${candidate.channel})`,
        variant: "success",
      });
    } catch (err) {
      pushToast({
        title:
          err instanceof UiEnqueueError ? err.message : "Download konnte nicht eingereiht werden.",
        variant: "error",
      });
    } finally {
      setEnqueuingKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const availableSenders = useMemo(() => {
    const set = new Set<string>();
    for (const s of inventory?.series ?? []) {
      for (const b of s.sources) set.add(b.label);
    }
    for (const m of inventory?.movies ?? []) {
      for (const b of m.sources) set.add(b.label);
    }
    return [...set].sort((a, b) => a.localeCompare(b, "de"));
  }, [inventory]);

  const filteredSeries = useMemo(() => {
    const q = wantedSearch.trim().toLowerCase();
    const list = (inventory?.series ?? []).filter((item) => {
      if (q && !item.title.toLowerCase().includes(q) && !String(item.tvdbId).includes(q)) {
        return false;
      }
      if (senderFilter && !item.sources.some((b) => b.label === senderFilter)) return false;
      return true;
    });
    return sortSeries(list, sortBy);
  }, [inventory?.series, wantedSearch, senderFilter, sortBy]);

  const filteredMovies = useMemo(() => {
    const q = wantedSearch.trim().toLowerCase();
    const list = (inventory?.movies ?? []).filter((item) => {
      if (q && !item.title.toLowerCase().includes(q) && !String(item.tmdbId).includes(q)) {
        return false;
      }
      if (senderFilter && !item.sources.some((b) => b.label === senderFilter)) return false;
      return true;
    });
    return sortMovies(list, sortBy);
  }, [inventory?.movies, wantedSearch, senderFilter, sortBy]);

  const filteredShows = useMemo(() => {
    const q = showsSearchQuery.trim().toLowerCase();
    if (!q) return shows;
    return shows.filter(
      (show) =>
        show.name.toLowerCase().includes(q) ||
        (show.germanName && show.germanName.toLowerCase().includes(q)) ||
        String(show.id).includes(q)
    );
  }, [shows, showsSearchQuery]);

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-5">
      <PageHeader
        title={t("shows.title")}
        description={t("shows.description")}
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!writesEnabled || syncingArr}
              onClick={() => void handleSyncArr()}
            >
              <RefreshCw className={syncingArr ? "w-4 h-4 animate-spin" : "w-4 h-4"} />
              Arr synchronisieren
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!writesEnabled || syncingCat}
              onClick={() => void handleSyncCatalogue()}
            >
              <Database className={syncingCat ? "w-4 h-4 animate-pulse" : "w-4 h-4"} />
              Katalog synchronisieren
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                void fetchInventory(availabilityFilter, kindFilter, cutoffOnly);
                if (activeTab === "shows") void fetchShows();
              }}
              disabled={isLoadingShows || isLoadingInventory}
            >
              <RefreshCw
                className={
                  isLoadingShows || isLoadingInventory ? "w-4 h-4 animate-spin" : "w-4 h-4"
                }
              />
              {t("common.refresh")}
            </Button>
          </>
        }
      />

      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as "wanted" | "shows")}
        className="space-y-4"
      >
        <TabsList>
          <TabsTrigger value="wanted" className="tabular-nums">
            {t("shows.tabWanted")}
            {inventory
              ? ` (${inventory.summary.wantedSeriesCount + inventory.summary.wantedMovieCount})`
              : ""}
          </TabsTrigger>
          <TabsTrigger value="shows" className="tabular-nums">
            {t("shows.tabCache")}
            {showsLoaded ? ` (${shows.length})` : ""}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="wanted" className="space-y-4">
          <ShowsToolbar
            availability={availabilityFilter}
            kind={kindFilter}
            sortBy={sortBy}
            cutoffOnly={cutoffOnly}
            searchText={wantedSearch}
            senderFilter={senderFilter}
            availableSenders={availableSenders}
            counts={{
              expiringSoon: inventory?.summary.expiringSoonCount ?? 0,
              matchBlocked: inventory?.summary.matchBlockedCount ?? 0,
              cutoffUnmet: inventory?.summary.cutoffUnmetCount ?? 0,
            }}
            onAvailabilityChange={setAvailabilityFilter}
            onKindChange={setKindFilter}
            onSortChange={setSortBy}
            onCutoffToggle={() => setCutoffOnly((prev) => !prev)}
            onSearchTextChange={setWantedSearch}
            onSenderFilterChange={setSenderFilter}
          />

          {inventoryError && (
            <p role="alert" className="text-sm text-status-error">
              {inventoryError}
            </p>
          )}

          {inventory && (
            <p className="text-xs text-muted-foreground tabular-nums">
              Abgeleitet aus Read-Only Arr-Snapshot ({inventory.summary.wantedSeriesCount} Serien /{" "}
              {inventory.summary.wantedEpisodeCount} fehlende Episoden,{" "}
              {inventory.summary.wantedMovieCount} fehlende Filme
              {(inventory.summary.matchBlockedCount ?? 0) > 0
                ? `, ${inventory.summary.matchBlockedCount} Match blockiert`
                : ""}
              ) × lokalem Katalog ({inventory.summary.catalogueItemCount.toLocaleString("de-DE")}{" "}
              Einträge) × SourceEnrichment. Sonarr und Radarr bleiben alleinige Besitz-Quelle.
            </p>
          )}

          {isLoadingInventory ? (
            <TableSkeleton rows={5} columns={5} />
          ) : !inventory || (filteredSeries.length === 0 && filteredMovies.length === 0) ? (
            <EmptyState
              icon={<Tv className="h-5 w-5" />}
              title="Keine passenden überwachten Titel gefunden"
              description="Konfiguriere Sonarr/Radarr in den Einstellungen, starte einen Sync oder lockere die aktiven Filter."
            />
          ) : (
            <div className="space-y-4">
              {filteredSeries.length > 0 && (
                <WantedSeriesTable
                  series={filteredSeries}
                  writesEnabled={writesEnabled}
                  enqueuingKeys={enqueuingKeys}
                  enqueuedKeys={enqueuedKeys}
                  onDirectEnqueue={(k, c, cat) => void handleDirectEnqueue(k, c, cat)}
                />
              )}
              {filteredMovies.length > 0 && (
                <WantedMoviesTable
                  movies={filteredMovies}
                  writesEnabled={writesEnabled}
                  enqueuingKeys={enqueuingKeys}
                  enqueuedKeys={enqueuedKeys}
                  onDirectEnqueue={(k, c, cat) => void handleDirectEnqueue(k, c, cat)}
                />
              )}
            </div>
          )}
        </TabsContent>

        <TabsContent value="shows" className="space-y-4">
          {showsError && (
            <p role="alert" className="text-sm text-status-error">
              {showsError}
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            Diese historischen Metadaten belegen weder aktuelle Mediathektreffer noch Downloads oder
            Arr-Importe. Aktuelle Quellen-/Fassungsgründe findest du in der{" "}
            <Link href="/search" className="underline">
              Suche
            </Link>
            , Job-/Importbelege bei{" "}
            <Link href="/downloads" className="underline">
              Downloads
            </Link>
            .
          </p>
          <Card>
            <CardContent className="p-4">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <Input
                  placeholder="Shows nach Titel oder TVDB-ID durchsuchen…"
                  value={showsSearchQuery}
                  onChange={(event) => setShowsSearchQuery(event.target.value)}
                  className="pl-10"
                />
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-3">
              <CardTitle as="h2" className="flex items-center gap-2 text-base">
                <Tv className="w-4 h-4" />
                Gespeicherte Shows ({filteredShows.length})
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {isLoadingShows ? (
                <div className="p-4">
                  <TableSkeleton rows={4} columns={5} />
                </div>
              ) : filteredShows.length === 0 ? (
                <div className="p-6">
                  <EmptyState
                    icon={<Tv className="h-5 w-5" />}
                    title={
                      showsSearchQuery
                        ? "Keine Shows für diese Suche gefunden"
                        : "Noch keine Shows im Metadaten-Cache"
                    }
                  />
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Name</TableHead>
                      <TableHead>Deutscher Titel</TableHead>
                      <TableHead>TVDB ID</TableHead>
                      <TableHead>Episoden</TableHead>
                      <TableHead>Erstausstrahlung</TableHead>
                      <TableHead className="text-right">Aktionen</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredShows.map((show) => (
                      <TableRow key={show.id}>
                        <TableCell className="font-medium">{show.name}</TableCell>
                        <TableCell>{show.germanName || "—"}</TableCell>
                        <TableCell>
                          <Badge variant="outline" className="tabular-nums">
                            {show.id}
                          </Badge>
                        </TableCell>
                        <TableCell className="tabular-nums">{show._count.episodes}</TableCell>
                        <TableCell className="tabular-nums">{show.firstAired || "—"}</TableCell>
                        <TableCell className="text-right">
                          <Link
                            href={`/search?type=series&q=${encodeURIComponent(show.germanName || show.name)}`}
                            className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
                          >
                            Suchen
                            <ExternalLink className="w-3 h-3" />
                          </Link>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
