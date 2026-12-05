"use client";

import { useState, useEffect, useCallback } from "react";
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
import { Input } from "@/components/ui/input";
import { RefreshCw, Search, Tv, Film, ExternalLink, Clock, ArrowUpDown } from "lucide-react";
import Link from "next/link";
import type { InventoryAvailabilityResponse } from "@/orchestration/availability";
import { formatExpiryBadge } from "@/lib/expiry-format";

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

type AvailabilityFilter = "all" | "available" | "not_found" | "expiring";
type MediaKindFilter = "all" | "series" | "movies";

function sortByEarliestExpiry<T extends { earliestAvailableUntil: string | null; title: string }>(
  items: T[],
  enabled: boolean
): T[] {
  if (!enabled) return items;
  return [...items].sort((a, b) => {
    const ta = a.earliestAvailableUntil
      ? Date.parse(a.earliestAvailableUntil)
      : Number.MAX_SAFE_INTEGER;
    const tb = b.earliestAvailableUntil
      ? Date.parse(b.earliestAvailableUntil)
      : Number.MAX_SAFE_INTEGER;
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
  const [availabilityFilter, setAvailabilityFilter] = useState<AvailabilityFilter>(() => {
    if (typeof window !== "undefined") {
      const expiring = new URLSearchParams(window.location.search).get("expiring");
      if (expiring) return "expiring";
    }
    return "all";
  });
  const [kindFilter, setKindFilter] = useState<MediaKindFilter>("all");
  const [sortByExpiry, setSortByExpiry] = useState(false);

  const fetchShows = useCallback(async () => {
    setIsLoadingShows(true);
    setShowsError(null);
    try {
      const res = await fetch("/api/shows", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setShows(Array.isArray(data) ? data : []);
      setFilteredShows(Array.isArray(data) ? data : []);
    } catch {
      setShowsError(
        "Die gespeicherten Shows konnten nicht geladen werden. Bitte erneut versuchen."
      );
    } finally {
      setIsLoadingShows(false);
    }
  }, []);

  const fetchInventory = useCallback(
    async (avail = availabilityFilter, kind = kindFilter) => {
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
        const res = await fetch(`/api/inventory?${params.toString()}`, { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as InventoryAvailabilityResponse;
        setInventory(data);
      } catch {
        setInventoryError("Der gesuchte Arr-Bestand konnte nicht geladen werden.");
      } finally {
        setIsLoadingInventory(false);
      }
    },
    [availabilityFilter, kindFilter]
  );

  useEffect(() => {
    void fetchShows();
  }, [fetchShows]);

  useEffect(() => {
    void fetchInventory(availabilityFilter, kindFilter);
  }, [availabilityFilter, kindFilter, fetchInventory]);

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

  const handleRefreshAll = () => {
    void fetchInventory(availabilityFilter, kindFilter);
    void fetchShows();
  };

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Bestand (Sonarr &amp; Radarr)</h1>
          <p className="text-muted-foreground text-sm">
            Abgeleitete Quellen-Verfügbarkeit, Ablauf-Radar und gespeicherte TVDB-Serien
          </p>
        </div>
        <Button
          variant="outline"
          onClick={handleRefreshAll}
          disabled={isLoadingShows || isLoadingInventory}
        >
          <RefreshCw
            className={`w-4 h-4 mr-2 ${isLoadingShows || isLoadingInventory ? "animate-spin" : ""}`}
          />
          Aktualisieren
        </Button>
      </div>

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
            <CardContent className="p-4 flex flex-wrap items-center justify-between gap-3">
              <div
                className="flex flex-wrap items-center gap-2"
                role="group"
                aria-label="Verfügbarkeit filtern"
              >
                {(
                  [
                    ["all", "Alle"],
                    ["available", "Verfügbar"],
                    ["expiring", "Bald ablaufend (≤ 7 Tage)"],
                    ["not_found", "Nicht gefunden"],
                  ] as const
                ).map(([value, label]) => (
                  <Button
                    key={value}
                    size="sm"
                    variant={availabilityFilter === value ? "default" : "outline"}
                    onClick={() => setAvailabilityFilter(value)}
                  >
                    {value === "expiring" && <Clock className="w-3.5 h-3.5 mr-1" />}
                    {label}
                    {value === "expiring" && inventory && inventory.summary.expiringSoonCount > 0
                      ? ` (${inventory.summary.expiringSoonCount})`
                      : ""}
                  </Button>
                ))}
              </div>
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
                <div
                  className="flex flex-wrap items-center gap-2"
                  role="group"
                  aria-label="Medientyp filtern"
                >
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
                      onClick={() => setKindFilter(value)}
                    >
                      {label}
                    </Button>
                  ))}
                </div>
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
          ) : !inventory || (inventory.series.length === 0 && inventory.movies.length === 0) ? (
            <Card>
              <CardContent className="p-8 text-center text-muted-foreground">
                Keine passenden überwachten fehlenden Titel gefunden. Konfiguriere Sonarr/Radarr in
                den{" "}
                <Link href="/settings" className="underline">
                  Einstellungen
                </Link>{" "}
                oder ändere den Filter.
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-4">
              {inventory.series.length > 0 && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2 text-base">
                      <Tv className="w-4 h-4" />
                      Überwachte Serien ({inventory.series.length})
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="p-0">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Serie</TableHead>
                          <TableHead>Fehlend</TableHead>
                          <TableHead>Quellen-Verfügbarkeit</TableHead>
                          <TableHead className="text-right">Aktion</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {sortByEarliestExpiry(
                          inventory.series,
                          sortByExpiry || availabilityFilter === "expiring"
                        ).map((series) => {
                          const expiry = formatExpiryBadge(series.earliestAvailableUntil);
                          return (
                            <TableRow key={series.tvdbId}>
                              <TableCell className="font-medium">
                                <div>{series.title}</div>
                                <div className="text-xs text-muted-foreground">
                                  TVDB {series.tvdbId}
                                </div>
                              </TableCell>
                              <TableCell>
                                <Badge variant="outline">
                                  {series.missingEpisodeCount} Episode(n)
                                </Badge>
                              </TableCell>
                              <TableCell>
                                <div className="flex flex-wrap gap-1.5">
                                  {expiry && (
                                    <Badge variant={expiry.urgent ? "destructive" : "outline"}>
                                      <Clock className="w-3 h-3 mr-1" />
                                      {expiry.label}
                                    </Badge>
                                  )}
                                  {series.sources.length > 0 ? (
                                    series.sources.map((badge) => (
                                      <Badge
                                        key={`${badge.source}-${badge.label}`}
                                        variant={badge.adOrOvOnly ? "secondary" : "default"}
                                      >
                                        {badge.label}
                                      </Badge>
                                    ))
                                  ) : (
                                    <Badge variant="outline">nicht gefunden</Badge>
                                  )}
                                </div>
                              </TableCell>
                              <TableCell className="text-right">
                                <Link href={series.searchHref}>
                                  <Button size="sm" variant="outline">
                                    <Search className="w-3.5 h-3.5 mr-1.5" />
                                    Suchen
                                  </Button>
                                </Link>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>
              )}

              {inventory.movies.length > 0 && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2 text-base">
                      <Film className="w-4 h-4" />
                      Überwachte Filme ({inventory.movies.length})
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="p-0">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Film</TableHead>
                          <TableHead>Jahr</TableHead>
                          <TableHead>Quellen-Verfügbarkeit</TableHead>
                          <TableHead className="text-right">Aktion</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {sortByEarliestExpiry(
                          inventory.movies,
                          sortByExpiry || availabilityFilter === "expiring"
                        ).map((movie) => {
                          const expiry = formatExpiryBadge(movie.earliestAvailableUntil);
                          return (
                            <TableRow key={movie.tmdbId}>
                              <TableCell className="font-medium">
                                <div>{movie.title}</div>
                                <div className="text-xs text-muted-foreground">
                                  TMDB {movie.tmdbId}
                                </div>
                              </TableCell>
                              <TableCell>{movie.year ?? "—"}</TableCell>
                              <TableCell>
                                <div className="flex flex-wrap gap-1.5">
                                  {expiry && (
                                    <Badge variant={expiry.urgent ? "destructive" : "outline"}>
                                      <Clock className="w-3 h-3 mr-1" />
                                      {expiry.label}
                                    </Badge>
                                  )}
                                  {movie.sources.length > 0 ? (
                                    movie.sources.map((badge) => (
                                      <Badge
                                        key={`${badge.source}-${badge.label}`}
                                        variant={badge.adOrOvOnly ? "secondary" : "default"}
                                      >
                                        {badge.label}
                                      </Badge>
                                    ))
                                  ) : (
                                    <Badge variant="outline">nicht gefunden</Badge>
                                  )}
                                </div>
                              </TableCell>
                              <TableCell className="text-right">
                                <Link href={movie.searchHref}>
                                  <Button size="sm" variant="outline">
                                    <Search className="w-3.5 h-3.5 mr-1.5" />
                                    Suchen
                                  </Button>
                                </Link>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>
              )}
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
