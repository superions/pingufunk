"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import { Input } from "@/components/ui/input";
import {
  RefreshCw,
  Search,
  Tv,
  ExternalLink,
  Clock,
  ArrowUpDown,
  Database,
  FolderSync,
} from "lucide-react";
import Link from "next/link";
import type { InventoryAvailabilityResponse } from "@/orchestration/availability";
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
  _count: {
    episodes: number;
  };
}

type AvailabilityFilter = "all" | "available" | "match_blocked" | "not_found" | "expiring";
type MediaKindFilter = "all" | "series" | "movies";

function parseExpiryTimestamp(raw: string | null): number {
  if (!raw) return Number.MAX_SAFE_INTEGER;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

function sortByEarliestExpiry<T extends { earliestAvailableUntil: string | null; title: string }>(
  items: T[],
  enabled: boolean
): T[] {
  if (!enabled) return items;
  return [...items].sort((a, b) => {
    const ta = parseExpiryTimestamp(a.earliestAvailableUntil);
    const tb = parseExpiryTimestamp(b.earliestAvailableUntil);
    return ta !== tb ? ta - tb : a.title.localeCompare(b.title, "de");
  });
}

export default function ShowsPage() {
  const [shows, setShows] = useState<Show[]>([]);
  const [filteredShows, setFilteredShows] = useState<Show[]>([]);
  const [isLoadingShows, setIsLoadingShows] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [showsError, setShowsError] = useState<string | null>(null);

  const [inventory, setInventory] = useState<InventoryAvailabilityResponse | null>(null);
  const [isLoadingInventory, setIsLoadingInventory] = useState(true);
  const [inventoryError, setInventoryError] = useState<string | null>(null);
  // Deterministic SSR/client initial value prevents React hydration mismatch; `?expiring=` is read post-mount.
  const [availabilityFilter, setAvailabilityFilter] = useState<AvailabilityFilter>("all");
  const [querySynced, setQuerySynced] = useState(false);
  const [kindFilter, setKindFilter] = useState<MediaKindFilter>("all");
  const [sortByExpiry, setSortByExpiry] = useState(false);
  const [wantedQuery, setWantedQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [syncingTarget, setSyncingTarget] = useState<"arr" | "catalogue" | null>(null);
  const [syncFeedback, setSyncFeedback] = useState<{ error: boolean; message: string } | null>(
    null
  );

  const showsAbortRef = useRef<AbortController | null>(null);
  const showsGenerationRef = useRef(0);
  const inventoryAbortRef = useRef<AbortController | null>(null);
  const inventoryGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  const activeFiltersRef = useRef({ availability: availabilityFilter, kind: kindFilter });

  useEffect(() => {
    activeFiltersRef.current = { availability: availabilityFilter, kind: kindFilter };
  }, [availabilityFilter, kindFilter]);

  useEffect(() => {
    const expiring = new URLSearchParams(window.location.search).get("expiring");
    if (expiring) setAvailabilityFilter("expiring");
    setQuerySynced(true);
  }, []);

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
      setFilteredShows(Array.isArray(data) ? data : []);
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
      if (generation === showsGenerationRef.current) {
        setIsLoadingShows(false);
      }
    }
  }, []);

  const fetchInventory = useCallback(
    async (avail = availabilityFilter, kind = kindFilter) => {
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
        if (avail === "expiring") {
          params.set("expiringWithinDays", "7");
        }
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
        if (generation === inventoryGenerationRef.current) {
          setIsLoadingInventory(false);
        }
      }
    },
    [availabilityFilter, kindFilter]
  );

  useEffect(() => {
    mountedRef.current = true;
    void fetchShows();
    return () => {
      mountedRef.current = false;
      showsAbortRef.current?.abort();
      inventoryAbortRef.current?.abort();
    };
  }, [fetchShows]);

  useEffect(() => {
    if (!querySynced) return;
    void fetchInventory(availabilityFilter, kindFilter);
  }, [querySynced, availabilityFilter, kindFilter, fetchInventory]);

  useEffect(() => {
    if (searchQuery.trim() === "") {
      setFilteredShows(shows);
    } else {
      const query = searchQuery.toLowerCase();
      setFilteredShows(
        shows.filter(
          (show) =>
            show.name.toLowerCase().includes(query) ||
            (show.germanName && show.germanName.toLowerCase().includes(query))
        )
      );
    }
  }, [searchQuery, shows]);

  const availableSources = useMemo(() => {
    if (!inventory) return [];
    const labels = new Set<string>();
    for (const s of inventory.series) {
      for (const badge of s.sources) labels.add(badge.source);
    }
    for (const m of inventory.movies) {
      for (const badge of m.sources) labels.add(badge.source);
    }
    return [...labels].sort((a, b) => a.localeCompare(b, "de"));
  }, [inventory]);

  useEffect(() => {
    if (sourceFilter && !availableSources.includes(sourceFilter)) {
      setSourceFilter("");
    }
  }, [availableSources, sourceFilter]);

  const visibleSeries = useMemo(() => {
    if (!inventory) return [];
    const q = wantedQuery.trim().toLowerCase();
    const filtered = inventory.series.filter((item) => {
      if (q && !item.title.toLowerCase().includes(q) && !String(item.tvdbId).includes(q)) {
        return false;
      }
      if (sourceFilter && !item.sources.some((s) => s.source === sourceFilter)) {
        return false;
      }
      return true;
    });
    return sortByEarliestExpiry(filtered, sortByExpiry || availabilityFilter === "expiring");
  }, [inventory, wantedQuery, sourceFilter, sortByExpiry, availabilityFilter]);

  const visibleMovies = useMemo(() => {
    if (!inventory) return [];
    const q = wantedQuery.trim().toLowerCase();
    const filtered = inventory.movies.filter((item) => {
      if (q && !item.title.toLowerCase().includes(q) && !String(item.tmdbId).includes(q)) {
        return false;
      }
      if (sourceFilter && !item.sources.some((s) => s.source === sourceFilter)) {
        return false;
      }
      return true;
    });
    return sortByEarliestExpiry(filtered, sortByExpiry || availabilityFilter === "expiring");
  }, [inventory, wantedQuery, sourceFilter, sortByExpiry, availabilityFilter]);

  const handleRefreshAll = () => {
    void fetchInventory(availabilityFilter, kindFilter);
    void fetchShows();
  };

  const triggerSync = async (target: "arr" | "catalogue") => {
    if (syncingTarget) return;
    setSyncingTarget(target);
    setSyncFeedback(null);
    try {
      if (target === "arr") {
        await apiFetch("/api/inventory/sync", { method: "POST" });
        setSyncFeedback({ error: false, message: "Arr-Bestand wurde erfolgreich synchronisiert." });
      } else {
        await apiFetch("/api/catalogue/sync", { method: "POST", body: { mode: "auto" } });
        setSyncFeedback({
          error: false,
          message: "Mediathek-Katalog wurde erfolgreich aktualisiert.",
        });
      }
      if (!mountedRef.current) return;
      const latest = activeFiltersRef.current;
      await fetchInventory(latest.availability, latest.kind);
    } catch (err) {
      if (!mountedRef.current) return;
      const detail =
        err instanceof ApiClientError && err.message.trim().length > 0 ? `: ${err.message}` : "";
      setSyncFeedback({
        error: true,
        message:
          target === "arr"
            ? `Arr-Sync fehlgeschlagen${detail}`
            : `Katalog-Sync fehlgeschlagen${detail}`,
      });
    } finally {
      if (mountedRef.current) {
        setSyncingTarget(null);
      }
    }
  };

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Bestand (Sonarr &amp; Radarr)</h1>
          <p className="text-muted-foreground text-sm">
            Abgeleitete Quellen-Verfügbarkeit, Ablauf-Radar und gespeicherte TVDB-Serien
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void triggerSync("arr")}
            disabled={syncingTarget !== null}
          >
            <FolderSync
              className={`w-4 h-4 mr-1.5 ${syncingTarget === "arr" ? "animate-spin" : ""}`}
            />
            Arr-Sync
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void triggerSync("catalogue")}
            disabled={syncingTarget !== null}
          >
            <Database
              className={`w-4 h-4 mr-1.5 ${syncingTarget === "catalogue" ? "animate-spin" : ""}`}
            />
            Katalog-Sync
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={handleRefreshAll}
            disabled={isLoadingShows || isLoadingInventory}
          >
            <RefreshCw
              className={`w-4 h-4 mr-1.5 ${isLoadingShows || isLoadingInventory ? "animate-spin" : ""}`}
            />
            Aktualisieren
          </Button>
        </div>
      </div>

      {syncFeedback &&
        (syncFeedback.error ? (
          <p role="alert" className="text-sm text-destructive">
            {syncFeedback.message}
          </p>
        ) : (
          <output className="block text-sm text-emerald-600 dark:text-emerald-400">
            {syncFeedback.message}
          </output>
        ))}

      <Tabs defaultValue="wanted" className="space-y-4">
        <TabsList>
          <TabsTrigger value="wanted">
            Gesuchter Bestand
            {inventory
              ? ` (${inventory.summary.wantedSeriesCount + inventory.summary.wantedMovieCount})`
              : ""}
          </TabsTrigger>
          <TabsTrigger value="shows">Historische Shows ({shows.length})</TabsTrigger>
        </TabsList>

        <TabsContent value="wanted" className="space-y-4">
          <Card>
            <CardContent className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <fieldset className="border-0 p-0 m-0 min-w-0">
                  <legend className="sr-only">Verfügbarkeit filtern</legend>
                  <div className="flex flex-wrap items-center gap-2">
                    {(
                      [
                        ["all", "Alle"],
                        ["available", "Verfügbar"],
                        ["expiring", "Bald ablaufend (≤ 7 Tage)"],
                        ["match_blocked", "Match blockiert"],
                        ["not_found", "Nicht gefunden"],
                      ] as const
                    ).map(([value, label]) => (
                      <Button
                        key={value}
                        size="sm"
                        variant={availabilityFilter === value ? "default" : "outline"}
                        aria-pressed={availabilityFilter === value}
                        onClick={() => setAvailabilityFilter(value)}
                      >
                        {value === "expiring" && <Clock className="w-3.5 h-3.5 mr-1" />}
                        {label}
                        {value === "expiring" &&
                        inventory &&
                        inventory.summary.expiringSoonCount > 0
                          ? ` (${inventory.summary.expiringSoonCount})`
                          : ""}
                      </Button>
                    ))}
                  </div>
                </fieldset>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant={sortByExpiry ? "secondary" : "outline"}
                    aria-pressed={sortByExpiry}
                    onClick={() => setSortByExpiry((prev) => !prev)}
                  >
                    <ArrowUpDown className="w-3.5 h-3.5 mr-1" />
                    Nach Ablaufdatum
                  </Button>
                  <fieldset className="border-0 p-0 m-0 min-w-0">
                    <legend className="sr-only">Medientyp filtern</legend>
                    <div className="flex flex-wrap items-center gap-2">
                      {(
                        [
                          ["all", "Serien & Filme"],
                          ["series", "Nur Serien"],
                          ["movies", "Nur Filme"],
                        ] as const
                      ).map(([value, label]) => (
                        <Button
                          key={value}
                          size="sm"
                          variant={kindFilter === value ? "secondary" : "outline"}
                          aria-pressed={kindFilter === value}
                          onClick={() => setKindFilter(value)}
                        >
                          {label}
                        </Button>
                      ))}
                    </div>
                  </fieldset>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <div className="relative flex-1 min-w-56">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                  <Input
                    aria-label="Gesuchten Bestand nach Titel oder ID filtern"
                    placeholder="Titel, TVDB- oder TMDB-ID filtern..."
                    value={wantedQuery}
                    onChange={(e) => setWantedQuery(e.target.value)}
                    className="pl-9 h-9"
                  />
                </div>
                {availableSources.length > 0 && (
                  <fieldset className="border-0 p-0 m-0 min-w-0">
                    <legend className="sr-only">Quelle filtern</legend>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs text-muted-foreground">Quelle:</span>
                      <Button
                        type="button"
                        size="sm"
                        variant={sourceFilter === "" ? "default" : "outline"}
                        className="h-7 px-2.5 text-xs"
                        aria-pressed={sourceFilter === ""}
                        onClick={() => setSourceFilter("")}
                      >
                        Alle
                      </Button>
                      {availableSources.map((src) => (
                        <Button
                          key={src}
                          type="button"
                          size="sm"
                          variant={sourceFilter === src ? "default" : "outline"}
                          className="h-7 px-2.5 text-xs"
                          aria-pressed={sourceFilter === src}
                          onClick={() => setSourceFilter(src)}
                        >
                          {src.toUpperCase()}
                        </Button>
                      ))}
                    </div>
                  </fieldset>
                )}
              </div>
            </CardContent>
          </Card>

          {inventoryError && (
            <p role="alert" className="text-sm text-destructive">
              {inventoryError}
            </p>
          )}

          {inventory && (
            <p className="text-xs text-muted-foreground">
              Abgeleitet aus Read-Only Arr-Snapshot ({inventory.summary.wantedSeriesCount} Serien /{" "}
              {inventory.summary.wantedEpisodeCount} fehlende Episoden,{" "}
              {inventory.summary.wantedMovieCount} fehlende Filme) × lokalem Katalog (
              {inventory.summary.catalogueItemCount.toLocaleString("de-DE")} Einträge) ×
              SourceEnrichment. Sonarr und Radarr bleiben alleinige Besitz-Quelle.
            </p>
          )}

          {isLoadingInventory ? (
            <Card>
              <CardContent className="p-8 text-center text-muted-foreground">
                Lade Bestands-Verfügbarkeit...
              </CardContent>
            </Card>
          ) : !inventory || (visibleSeries.length === 0 && visibleMovies.length === 0) ? (
            <Card>
              <CardContent className="p-8 text-center text-muted-foreground">
                {wantedQuery || sourceFilter ? (
                  "Keine Titel für den aktiven Text- oder Quellenfilter gefunden."
                ) : (
                  <>
                    Keine passenden überwachten fehlenden Titel gefunden. Konfiguriere Sonarr/Radarr
                    in den{" "}
                    <Link href="/settings" className="underline">
                      Einstellungen
                    </Link>{" "}
                    oder ändere den Filter.
                  </>
                )}
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-4">
              {visibleSeries.length > 0 && <WantedSeriesTable series={visibleSeries} />}

              {visibleMovies.length > 0 && <WantedMoviesTable movies={visibleMovies} />}
            </div>
          )}
        </TabsContent>

        <TabsContent value="shows" className="space-y-4">
          {showsError && (
            <p role="alert" className="text-sm text-destructive">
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
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <Input
                  placeholder="Shows durchsuchen..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="pl-10"
                />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <Tv className="w-4 h-4" />
                Gespeicherte Shows ({filteredShows.length})
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {isLoadingShows ? (
                <div className="p-8 text-center text-muted-foreground">Lade Shows...</div>
              ) : filteredShows.length === 0 ? (
                <div className="p-8 text-center text-muted-foreground">
                  {searchQuery
                    ? "Keine Shows für diese Suche gefunden."
                    : "Noch keine Shows im Metadaten-Cache gespeichert."}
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
                          <Badge variant="outline">{show.id}</Badge>
                        </TableCell>
                        <TableCell>{show._count.episodes}</TableCell>
                        <TableCell>{show.firstAired || "—"}</TableCell>
                        <TableCell className="text-right">
                          <Link
                            href={`/search?q=${encodeURIComponent(show.germanName || show.name)}`}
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
