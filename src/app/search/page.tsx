"use client";

import type { CatalogueMetadata } from "@/lib/catalogue-metadata";

import { useState, useEffect, useRef } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Clock, Download, Search, Subtitles } from "lucide-react";
import { formatDuration, formatSize, formatDate } from "@/lib/formatters";
import { formatExpiryBadge } from "@/lib/expiry-format";
import type { UiNzbDownloads } from "@/types";
import { useContentSearch } from "@/hooks/use-content-search";
import { apiFetch } from "@/lib/api-client";
import { SearchCoverageNotice } from "@/components/search-coverage-notice";
import { enqueueUiNzb, UiEnqueueError, type UiEnqueueRequest } from "@/lib/ui-enqueue";
import { UncertainEnqueue } from "@/components/uncertain-enqueue";
import { DecisionDiagnosis } from "@/components/decision-diagnosis";

interface SearchResult extends CatalogueMetadata {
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
  url_website: string;
  category?: "movie" | "tv" | "unknown";
  resolution?: string | null;
  subtitleLanguages?: string[];
  availableUntil?: string | null;
  nzbDownloads: UiNzbDownloads;
  nzbFingerprints: UiNzbDownloads;
}

type SearchMediaType = "all" | "series" | "movie";

const DEFAULT_CATEGORIES = ["sonarr", "radarr", "tv", "movies", "default"];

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

export default function SearchPage() {
  const [searchQuery, setSearchQuery] = useState("");
  const [mediaType, setMediaType] = useState<SearchMediaType>("all");
  const [selectedChannel, setSelectedChannel] = useState("");
  const {
    results: searchResults,
    channels,
    isSearching,
    submittedQuery,
    error: searchError,
    coverage,
    diagnostics,
    search,
  } = useContentSearch<SearchResult>(mediaType, selectedChannel);
  const [availableCategories, setAvailableCategories] = useState<string[]>(DEFAULT_CATEGORIES);
  const [selectedCategories, setSelectedCategories] = useState<Record<string, string>>({});
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadingIds, setDownloadingIds] = useState<Set<string>>(new Set());
  const [uncertain, setUncertain] = useState<{ id: string; request: UiEnqueueRequest } | null>(
    null
  );
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [renditions, setRenditions] = useState<Record<string, keyof UiNzbDownloads>>({});
  const initializedFromUrl = useRef(false);

  useEffect(() => {
    let active = true;
    apiFetch<{ categories?: unknown }>("/api/downloads?queueLimit=1&historyLimit=1")
      .then((data) => {
        if (!active || !data || !Array.isArray(data.categories)) return;
        const cats = data.categories.filter(
          (entry): entry is string => typeof entry === "string" && entry.trim().length > 0
        );
        if (cats.length > 0) {
          setAvailableCategories([...new Set([...cats, "default"])]);
        }
      })
      .catch(() => {
        /* Fallback default categories already active. */
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (initializedFromUrl.current || typeof window === "undefined") return;
    initializedFromUrl.current = true;
    const params = new URLSearchParams(window.location.search);
    const initialType = parseInitialMediaType(params.get("type"));
    const initialChannel = params.get("channel")?.trim() ?? "";
    setMediaType(initialType);
    setSelectedChannel(initialChannel);
    const initial = params.get("q")?.trim();
    if (initial && initial.length >= 2) {
      setSearchQuery(initial);
      void search(initial, initialType, initialChannel);
    }
  }, [search]);

  const syncUrlParam = (key: string, value: string | null) => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
    window.history.replaceState({}, "", `${url.pathname}${url.search}`);
  };

  const selectMediaType = (nextType: SearchMediaType) => {
    setMediaType(nextType);
    syncUrlParam("type", nextType === "movie" ? "movies" : nextType === "series" ? "series" : null);
    if (searchQuery.trim().length >= 2) {
      void search(searchQuery, nextType, selectedChannel);
    }
  };

  const selectChannel = (nextChannel: string) => {
    setSelectedChannel(nextChannel);
    syncUrlParam("channel", nextChannel || null);
    if (submittedQuery.trim().length >= 2 || searchQuery.trim().length >= 2) {
      void search(submittedQuery || searchQuery, mediaType, nextChannel);
    }
  };

  const handleSearch = async () => {
    setDownloadError(null);
    setConfirmation(null);
    syncUrlParam("q", searchQuery.trim() || null);
    await search(searchQuery, mediaType, selectedChannel);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      void handleSearch();
    }
  };

  const submitDownload = async (id: string, request: UiEnqueueRequest, newIntent = false) => {
    setDownloadError(null);
    setConfirmation(null);
    setDownloadingIds((prev) => new Set(prev).add(id));

    try {
      await enqueueUiNzb(request, newIntent);
      setUncertain(null);
      setConfirmation("Download wurde in die Warteschlange eingereiht.");
    } catch (error) {
      setUncertain({ id, request });
      setDownloadError(
        error instanceof UiEnqueueError ? error.message : "Auftrag nicht bestätigt. Queue prüfen."
      );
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
    const fallbackCat = defaultCategoryFor(result, mediaType);
    const category = selectedCategories[result.id] ?? fallbackCat;
    await submitDownload(result.id, {
      nzb,
      fingerprint: result.nzbFingerprints?.[quality] ?? "",
      category,
    });
  };

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Suche</h1>
        <p className="text-muted-foreground text-sm">
          Suche direkt im lokalen Mediathek-Katalog und den aktivierten Quellen
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Mediathek durchsuchen</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <fieldset className="border-0 p-0 m-0 min-w-0">
            <legend className="sr-only">Medientyp</legend>
            <div className="flex flex-wrap items-center gap-2">
              {(
                [
                  ["all", "Alle"],
                  ["series", "Serien"],
                  ["movie", "Filme"],
                ] as const
              ).map(([value, label]) => (
                <Button
                  key={value}
                  type="button"
                  size="sm"
                  variant={mediaType === value ? "default" : "outline"}
                  aria-pressed={mediaType === value}
                  onClick={() => selectMediaType(value)}
                >
                  {label}
                </Button>
              ))}
              {mediaType === "movie" && (
                <span className="text-xs text-muted-foreground">
                  Filtert auf Mindestlaufzeit für Filme und blendet erkannte Serien aus
                </span>
              )}
              {mediaType === "series" && (
                <span className="text-xs text-muted-foreground">
                  Blendet als Film erkannte Themen aus
                </span>
              )}
            </div>
          </fieldset>
          <div className="flex gap-2">
            <Input
              placeholder="Titel, Thema oder Sendung eingeben..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={handleKeyDown}
              className="flex-1"
              aria-label="Suchbegriff"
            />
            <Button type="button" onClick={() => void handleSearch()} disabled={isSearching}>
              <Search className="w-4 h-4 mr-2" />
              {isSearching ? "Suche..." : "Suchen"}
            </Button>
          </div>
          {channels.length > 0 && (
            <fieldset className="border-0 p-0 m-0 min-w-0 pt-1">
              <legend className="sr-only">Sender filtern</legend>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-muted-foreground mr-1">Sender:</span>
                <Button
                  type="button"
                  size="sm"
                  variant={selectedChannel === "" ? "default" : "outline"}
                  className="h-7 px-2.5 text-xs"
                  aria-pressed={selectedChannel === ""}
                  onClick={() => selectChannel("")}
                >
                  Alle Sender
                </Button>
                {channels.map((ch) => (
                  <Button
                    key={ch}
                    type="button"
                    size="sm"
                    variant={selectedChannel === ch ? "default" : "outline"}
                    className="h-7 px-2.5 text-xs"
                    aria-pressed={selectedChannel === ch}
                    onClick={() => selectChannel(ch)}
                  >
                    {ch}
                  </Button>
                ))}
              </div>
            </fieldset>
          )}
          {searchError && (
            <p role="alert" className="text-sm text-destructive mt-2">
              {searchError}
            </p>
          )}
          {downloadError && (
            <p role="alert" className="text-sm text-destructive mt-2">
              {downloadError}
            </p>
          )}
          {confirmation && (
            <output className="block text-sm text-emerald-600 dark:text-emerald-400 mt-2">
              {confirmation}
            </output>
          )}
          {uncertain && (
            <div className="mt-3">
              <UncertainEnqueue
                busy={downloadingIds.has(uncertain.id)}
                retry={() => void submitDownload(uncertain.id, uncertain.request, false)}
                startNew={() => void submitDownload(uncertain.id, uncertain.request, true)}
              />
            </div>
          )}
        </CardContent>
      </Card>

      {coverage && <SearchCoverageNotice coverage={coverage} />}

      {diagnostics && <DecisionDiagnosis report={diagnostics} />}

      {submittedQuery && !isSearching && searchResults.length === 0 && !searchError && (
        <Card>
          <CardContent className="p-8 text-center text-muted-foreground">
            Keine Ergebnisse für &quot;{submittedQuery}&quot;
            {selectedChannel ? ` auf Sender "${selectedChannel}"` : ""} gefunden.
          </CardContent>
        </Card>
      )}

      {searchResults.length > 0 && (
        <div className="space-y-3">
          <div className="text-sm text-muted-foreground">
            {searchResults.length} Ergebnis(se) für &quot;{submittedQuery}&quot;
            {selectedChannel ? ` · Sender: ${selectedChannel}` : ""}
          </div>
          {searchResults.map((result) => {
            const renditionKeys = Object.keys(result.nzbDownloads) as Array<keyof UiNzbDownloads>;
            const selectedKey =
              renditions[result.id] && renditionKeys.includes(renditions[result.id])
                ? renditions[result.id]
                : renditionKeys[0];
            const fallbackCategory = defaultCategoryFor(result, mediaType);
            const selectedCategory = selectedCategories[result.id] ?? fallbackCategory;
            const categoryOptions = availableCategories.includes(selectedCategory)
              ? availableCategories
              : [...availableCategories, selectedCategory];
            const expiry = formatExpiryBadge(result.availableUntil);
            const isDownloading = downloadingIds.has(result.id);

            return (
              <Card key={result.id}>
                <CardContent className="p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
                  <div className="space-y-1.5 flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline">{result.channel}</Badge>
                      <span className="text-xs text-muted-foreground">{result.topic}</span>
                      {result.category && result.category !== "unknown" && (
                        <Badge variant="secondary">
                          {result.category === "movie" ? "Film" : "Serie"}
                        </Badge>
                      )}
                      {result.resolution && <Badge variant="default">{result.resolution}</Badge>}
                      {result.audioLanguage && (
                        <Badge variant="outline">{result.audioLanguage.toUpperCase()}</Badge>
                      )}
                      {result.subtitleLanguages && result.subtitleLanguages.length > 0 && (
                        <Badge variant="outline">
                          <Subtitles className="w-3 h-3 mr-1" />
                          UT: {result.subtitleLanguages.map((l) => l.toUpperCase()).join(", ")}
                        </Badge>
                      )}
                      {result.audioDescription && <Badge variant="secondary">AD</Badge>}
                      {result.signLanguage && <Badge variant="secondary">DGS</Badge>}
                      {result.originalVersion && <Badge variant="secondary">OV</Badge>}
                      {result.clearSpeech && <Badge variant="secondary">Klare Sprache</Badge>}
                      {expiry && (
                        <Badge variant={expiry.urgent ? "destructive" : "outline"}>
                          <Clock className="w-3 h-3 mr-1" />
                          {expiry.label}
                        </Badge>
                      )}
                    </div>
                    <h3 className="font-semibold text-base truncate">{result.title}</h3>
                    {result.description && (
                      <p className="text-xs text-muted-foreground line-clamp-2">
                        {result.description}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-3 text-xs text-muted-foreground pt-0.5">
                      <span>Dauer: {formatDuration(result.duration)}</span>
                      {result.size > 0 && <span>Größe: {formatSize(result.size)}</span>}
                      <span>Datum: {formatDate(result.timestamp)}</span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <select
                      aria-label={`Kategorie für ${result.title}`}
                      className="h-9 rounded-md border border-input bg-background px-2 text-xs"
                      value={selectedCategory}
                      onChange={(e) =>
                        setSelectedCategories((prev) => ({
                          ...prev,
                          [result.id]: e.target.value,
                        }))
                      }
                    >
                      {categoryOptions.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                    {renditionKeys.length > 1 && (
                      <select
                        aria-label={`Qualität für ${result.title}`}
                        className="h-9 rounded-md border border-input bg-background px-2 text-xs"
                        value={selectedKey ?? ""}
                        onChange={(e) =>
                          setRenditions((prev) => ({
                            ...prev,
                            [result.id]: e.target.value as keyof UiNzbDownloads,
                          }))
                        }
                      >
                        {renditionKeys.map((key) => (
                          <option key={key} value={key}>
                            {key}
                          </option>
                        ))}
                      </select>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void handleDownload(result)}
                      disabled={isDownloading || renditionKeys.length === 0}
                    >
                      <Download className="w-4 h-4 mr-1.5" />
                      {isDownloading ? "Startet..." : "Herunterladen"}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
