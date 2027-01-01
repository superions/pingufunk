"use client";

import type { CatalogueMetadata } from "@/lib/catalogue-metadata";

import { useState, useEffect, useMemo, useRef } from "react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Check, Clock, Download, ExternalLink, Search, Subtitles } from "lucide-react";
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
  providerId?: string;
  resolution?: string | null;
  subtitleLanguages?: string[];
  availableUntil?: string | null;
  nzbDownloads: UiNzbDownloads;
  nzbFingerprints: UiNzbDownloads;
}

type SearchMediaType = "all" | "series" | "movie";
type SearchSortOrder = "date" | "duration" | "size" | "channel";

const DEFAULT_CATEGORIES = ["sonarr", "radarr", "tv", "movies", "default"];

const PROVIDER_LABELS: Record<string, string> = {
  mediathekview: "MediathekView",
  orf: "ORF",
  srf: "SRF",
  youtube: "YouTube",
};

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

function safeExternalWebsiteUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export default function SearchPage() {
  const [searchQuery, setSearchQuery] = useState("");
  const [mediaType, setMediaType] = useState<SearchMediaType>("all");
  const [selectedChannel, setSelectedChannel] = useState("");
  const [selectedProvider, setSelectedProvider] = useState("");
  const [resultLimit, setResultLimit] = useState<50 | 100>(50);
  const [sortBy, setSortBy] = useState<SearchSortOrder>("date");
  const {
    results: searchResults,
    channels,
    providerCounts,
    isSearching,
    submittedQuery,
    error: searchError,
    coverage,
    diagnostics,
    search,
  } = useContentSearch<SearchResult>(mediaType, selectedChannel, selectedProvider, resultLimit);
  const [availableCategories, setAvailableCategories] = useState<string[]>(DEFAULT_CATEGORIES);
  const [selectedCategories, setSelectedCategories] = useState<Record<string, string>>({});
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadingIds, setDownloadingIds] = useState<Set<string>>(new Set());
  const [enqueuedIds, setEnqueuedIds] = useState<Set<string>>(new Set());
  const [selectedResultIds, setSelectedResultIds] = useState<Set<string>>(new Set());
  const [batchEnqueueing, setBatchEnqueueing] = useState(false);
  const [uncertain, setUncertain] = useState<{ id: string; request: UiEnqueueRequest } | null>(
    null
  );
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [renditions, setRenditions] = useState<Record<string, keyof UiNzbDownloads>>({});
  const initializedFromUrl = useRef(false);
  const searchGenerationRef = useRef(0);
  const downloadingIdsRef = useRef(downloadingIds);

  useEffect(() => {
    downloadingIdsRef.current = downloadingIds;
  }, [downloadingIds]);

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
    const initialProvider = params.get("provider")?.trim() ?? "";
    setMediaType(initialType);
    setSelectedChannel(initialChannel);
    setSelectedProvider(initialProvider);
    const initial = params.get("q")?.trim();
    if (initial && initial.length >= 2) {
      setSearchQuery(initial);
      void search(initial, {
        type: initialType,
        channel: initialChannel,
        provider: initialProvider,
      });
    }
  }, [search]);

  useEffect(() => {
    searchGenerationRef.current += 1;
    setSelectedResultIds(new Set());
  }, [searchResults]);

  useEffect(() => {
    setEnqueuedIds(new Set());
  }, [submittedQuery]);

  const sortedResults = useMemo(() => {
    if (sortBy === "date") return searchResults;
    const copy = [...searchResults];
    if (sortBy === "duration") {
      copy.sort((a, b) => b.duration - a.duration || b.timestamp - a.timestamp);
    } else if (sortBy === "size") {
      copy.sort((a, b) => b.size - a.size || b.timestamp - a.timestamp);
    } else if (sortBy === "channel") {
      copy.sort((a, b) => a.channel.localeCompare(b.channel, "de") || b.timestamp - a.timestamp);
    }
    return copy;
  }, [searchResults, sortBy]);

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
    const activeQuery = submittedQuery.trim() || searchQuery.trim();
    if (activeQuery.length >= 2) {
      void search(activeQuery, {
        type: nextType,
        channel: selectedChannel,
        provider: selectedProvider,
        limit: resultLimit,
        abortInFlight: true,
      });
    }
  };

  const selectChannel = (nextChannel: string) => {
    setSelectedChannel(nextChannel);
    syncUrlParam("channel", nextChannel || null);
    const activeQuery = submittedQuery.trim() || searchQuery.trim();
    if (activeQuery.length >= 2) {
      void search(activeQuery, {
        type: mediaType,
        channel: nextChannel,
        provider: selectedProvider,
        limit: resultLimit,
        abortInFlight: true,
      });
    }
  };

  const selectProvider = (nextProvider: string) => {
    setSelectedProvider(nextProvider);
    syncUrlParam("provider", nextProvider || null);
    const activeQuery = submittedQuery.trim() || searchQuery.trim();
    if (activeQuery.length >= 2) {
      void search(activeQuery, {
        type: mediaType,
        channel: selectedChannel,
        provider: nextProvider,
        limit: resultLimit,
        abortInFlight: true,
      });
    }
  };

  const selectResultLimit = (nextLimit: 50 | 100) => {
    setResultLimit(nextLimit);
    const activeQuery = submittedQuery.trim() || searchQuery.trim();
    if (activeQuery.length >= 2) {
      void search(activeQuery, {
        type: mediaType,
        channel: selectedChannel,
        provider: selectedProvider,
        limit: nextLimit,
        abortInFlight: true,
      });
    }
  };

  const handleSearch = async () => {
    setDownloadError(null);
    setConfirmation(null);
    syncUrlParam("q", searchQuery.trim() || null);
    await search(searchQuery, {
      type: mediaType,
      channel: selectedChannel,
      provider: selectedProvider,
      limit: resultLimit,
      abortInFlight: false,
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      void handleSearch();
    }
  };

  const buildEnqueueRequest = (result: SearchResult): UiEnqueueRequest | null => {
    const keys = Object.keys(result.nzbDownloads) as Array<keyof UiNzbDownloads>;
    const quality =
      renditions[result.id] && keys.includes(renditions[result.id])
        ? renditions[result.id]
        : keys[0];
    if (!quality) return null;
    const nzb = result.nzbDownloads[quality];
    if (!nzb) return null;
    const fallbackCat = defaultCategoryFor(result, mediaType);
    const category = selectedCategories[result.id] ?? fallbackCat;
    return {
      nzb,
      fingerprint: result.nzbFingerprints?.[quality] ?? "",
      category,
    };
  };

  const submitDownload = async (id: string, request: UiEnqueueRequest, newIntent = false) => {
    setDownloadError(null);
    setConfirmation(null);
    setDownloadingIds((prev) => new Set(prev).add(id));

    try {
      await enqueueUiNzb(request, newIntent);
      setUncertain(null);
      setEnqueuedIds((prev) => new Set(prev).add(id));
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
    const req = buildEnqueueRequest(result);
    if (!req) return;
    await submitDownload(result.id, req);
  };

  const handleBatchEnqueue = async () => {
    const chosen = sortedResults.filter(
      (r) => selectedResultIds.has(r.id) && !downloadingIdsRef.current.has(r.id)
    );
    if (chosen.length === 0 || batchEnqueueing) return;
    const batchGen = searchGenerationRef.current;
    setBatchEnqueueing(true);
    setUncertain(null);
    setDownloadError(null);
    setConfirmation(null);
    let okCount = 0;
    const remainingSelected = new Set<string>(chosen.map((item) => item.id));
    let lastErrorMessage: string | null = null;
    let haltedGlobally = false;

    for (const item of chosen) {
      if (batchGen !== searchGenerationRef.current) break;
      const req = buildEnqueueRequest(item);
      if (!req) {
        remainingSelected.delete(item.id);
        continue;
      }
      setDownloadingIds((prev) => new Set(prev).add(item.id));
      try {
        await enqueueUiNzb(req, false);
        okCount += 1;
        remainingSelected.delete(item.id);
        if (batchGen === searchGenerationRef.current) {
          setEnqueuedIds((prev) => new Set(prev).add(item.id));
        }
      } catch (err) {
        lastErrorMessage =
          err instanceof UiEnqueueError ? err.message : "Auftrag nicht bestätigt. Queue prüfen.";
        // Abort remaining batch immediately on global server blocks (maintenance, auth, CSRF)
        // instead of hammering /api/downloads and filling sessionStorage with unconfirmed keys.
        if (
          err instanceof UiEnqueueError &&
          err.httpStatus !== undefined &&
          [401, 403, 503].includes(err.httpStatus)
        ) {
          haltedGlobally = true;
          break;
        }
      } finally {
        setDownloadingIds((prev) => {
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
      }
    }

    setBatchEnqueueing(false);
    if (batchGen !== searchGenerationRef.current) return;
    // Keep only unconfirmed/unprocessed items checked so the user can inspect or retry safely.
    setSelectedResultIds(remainingSelected);
    const failCount = remainingSelected.size;
    if (okCount > 0 && failCount === 0) {
      setConfirmation(`${okCount} Download(s) in die Warteschlange eingereiht.`);
    } else if (haltedGlobally && lastErrorMessage) {
      setDownloadError(
        okCount > 0
          ? `${okCount} eingereiht, Abbruch bei restlichen ${failCount}: ${lastErrorMessage}`
          : lastErrorMessage
      );
    } else if (okCount > 0 && failCount > 0) {
      setDownloadError(
        `${okCount} eingereiht, ${failCount} nicht bestätigt${lastErrorMessage ? ` (${lastErrorMessage})` : ". Bitte Queue prüfen."}`
      );
    } else {
      setDownloadError(
        lastErrorMessage ?? "Keiner der ausgewählten Downloads konnte eingereiht werden."
      );
    }
  };

  const toggleResultSelected = (id: string) => {
    setSelectedResultIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const activeProviders = Object.entries(providerCounts).filter(
    ([id, count]) => count > 0 || id === selectedProvider
  );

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
          <div className="flex flex-wrap items-center justify-between gap-2">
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
            <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <span>Limit</span>
              <select
                aria-label="Maximale Trefferanzahl"
                className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                value={resultLimit}
                onChange={(e) => selectResultLimit(Number(e.target.value) === 100 ? 100 : 50)}
              >
                <option value={50}>50 Ergebnisse</option>
                <option value={100}>100 Ergebnisse</option>
              </select>
            </label>
          </div>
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
          {(activeProviders.length > 1 || selectedProvider !== "") && (
            <fieldset className="border-0 p-0 m-0 min-w-0 pt-1">
              <legend className="sr-only">Quelle filtern</legend>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-muted-foreground mr-1">Quelle:</span>
                <Button
                  type="button"
                  size="sm"
                  variant={selectedProvider === "" ? "default" : "outline"}
                  className="h-7 px-2.5 text-xs"
                  aria-pressed={selectedProvider === ""}
                  onClick={() => selectProvider("")}
                >
                  Alle Quellen
                </Button>
                {activeProviders.map(([id, count]) => (
                  <Button
                    key={id}
                    type="button"
                    size="sm"
                    variant={selectedProvider === id ? "default" : "outline"}
                    className="h-7 px-2.5 text-xs"
                    aria-pressed={selectedProvider === id}
                    onClick={() => selectProvider(id)}
                  >
                    {PROVIDER_LABELS[id] ?? id} ({count})
                  </Button>
                ))}
              </div>
            </fieldset>
          )}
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

      {sortedResults.length > 0 && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-sm text-muted-foreground">
              {sortedResults.length} Ergebnis(se) für &quot;{submittedQuery}&quot;
              {selectedChannel ? ` · Sender: ${selectedChannel}` : ""}
              {selectedProvider
                ? ` · Quelle: ${PROVIDER_LABELS[selectedProvider] ?? selectedProvider}`
                : ""}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {selectedResultIds.size > 0 && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    disabled={batchEnqueueing}
                    onClick={() => void handleBatchEnqueue()}
                  >
                    <Download className="w-4 h-4 mr-1.5" />
                    {batchEnqueueing
                      ? "Reihe ein…"
                      : `${selectedResultIds.size} ausgewählte einreihen`}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={batchEnqueueing}
                    onClick={() => setSelectedResultIds(new Set())}
                  >
                    Auswahl aufheben
                  </Button>
                </>
              )}
              <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <span>Sortierung</span>
                <select
                  aria-label="Ergebnisse sortieren"
                  className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SearchSortOrder)}
                >
                  <option value="date">Datum (neueste)</option>
                  <option value="duration">Dauer (längste)</option>
                  <option value="size">Größe (größte)</option>
                  <option value="channel">Sender (A–Z)</option>
                </select>
              </label>
            </div>
          </div>

          {sortedResults.map((result) => {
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
            const isEnqueued = enqueuedIds.has(result.id);
            const websiteHref = safeExternalWebsiteUrl(result.url_website);

            return (
              <Card key={result.id}>
                <CardContent className="p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
                  <div className="flex items-start gap-3 flex-1 min-w-0">
                    <input
                      type="checkbox"
                      aria-label={`Ergebnis ${result.title} für Sammel-Download auswählen`}
                      checked={selectedResultIds.has(result.id)}
                      disabled={renditionKeys.length === 0 || batchEnqueueing}
                      onChange={() => toggleResultSelected(result.id)}
                      className="mt-1 h-4 w-4 rounded border accent-primary shrink-0"
                    />
                    <div className="space-y-1.5 flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline">{result.channel}</Badge>
                        <span className="text-xs text-muted-foreground">{result.topic}</span>
                        {result.providerId && result.providerId !== "mediathekview" && (
                          <Badge variant="outline" className="text-[11px]">
                            {PROVIDER_LABELS[result.providerId] ?? result.providerId}
                          </Badge>
                        )}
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
                        {isEnqueued && (
                          <Badge
                            variant="outline"
                            className="border-emerald-500/60 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                          >
                            <Check className="w-3 h-3 mr-1" />
                            Eingereiht
                          </Badge>
                        )}
                      </div>
                      <h3 className="font-semibold text-base truncate" title={result.title}>
                        {result.title}
                      </h3>
                      {result.description && (
                        <p className="text-xs text-muted-foreground line-clamp-2">
                          {result.description}
                        </p>
                      )}
                      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground pt-0.5">
                        <span>Dauer: {formatDuration(result.duration)}</span>
                        {result.size > 0 && <span>Größe: {formatSize(result.size)}</span>}
                        <span>Datum: {formatDate(result.timestamp)}</span>
                        {websiteHref && (
                          <a
                            href={websiteHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-primary hover:underline"
                          >
                            Mediathek öffnen
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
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
                      variant={isEnqueued ? "outline" : "default"}
                      onClick={() => void handleDownload(result)}
                      disabled={isDownloading || batchEnqueueing || renditionKeys.length === 0}
                    >
                      {isEnqueued ? (
                        <Check className="w-4 h-4 mr-1.5" />
                      ) : (
                        <Download className="w-4 h-4 mr-1.5" />
                      )}
                      {isDownloading
                        ? "Startet..."
                        : isEnqueued
                          ? "Erneut einreihen"
                          : "Herunterladen"}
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
