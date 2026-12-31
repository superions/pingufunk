"use client";

import { Filter, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import type { UiSearchSortBy, UiSearchSortOrder } from "@/lib/ui-search-coverage";
import type { ClientQualityFilters, SearchMediaType } from "./search-types";

const PROVIDER_LABELS: Record<string, string> = {
  mediathek: "Mediathek",
  mediathekview: "Mediathek",
  srf: "SRF",
  youtube: "YouTube",
};

interface SearchFilterBarProps {
  searchQuery: string;
  mediaType: SearchMediaType;
  selectedProvider: string;
  selectedChannel: string;
  sortKey: `${UiSearchSortBy}:${UiSearchSortOrder}`;
  channels: string[];
  providerCounts: Record<string, number>;
  qualityFilters: ClientQualityFilters;
  seriesFilterHint: string | null;
  isSearching: boolean;
  onQueryChange: (next: string) => void;
  onSubmit: () => void;
  onMediaTypeChange: (next: SearchMediaType) => void;
  onProviderChange: (next: string) => void;
  onChannelChange: (next: string) => void;
  onSortChange: (next: `${UiSearchSortBy}:${UiSearchSortOrder}`) => void;
  onQualityFiltersChange: (next: ClientQualityFilters) => void;
}

/** Search input, media-type/provider/channel facets, sorting, and edition/quality filters. */
export function SearchFilterBar({
  searchQuery,
  mediaType,
  selectedProvider,
  selectedChannel,
  sortKey,
  channels,
  providerCounts,
  qualityFilters,
  seriesFilterHint,
  isSearching,
  onQueryChange,
  onSubmit,
  onMediaTypeChange,
  onProviderChange,
  onChannelChange,
  onSortChange,
  onQualityFiltersChange,
}: SearchFilterBarProps) {
  const providerKeys = Object.keys(providerCounts);

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle as="h2" className="text-base">
          Mediathek &amp; Quellen durchsuchen
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <fieldset className="border-0 p-0 m-0 min-w-0">
            <legend className="sr-only">Medientyp</legend>
            <div className="flex flex-wrap items-center gap-1.5">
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
                  onClick={() => onMediaTypeChange(value)}
                >
                  {label}
                </Button>
              ))}
              {mediaType === "movie" && (
                <span className="text-xs text-muted-foreground ml-1">
                  Filtert auf Filme &amp; Mindestlaufzeit
                </span>
              )}
              {mediaType === "series" && seriesFilterHint && (
                <span className="text-xs text-muted-foreground ml-1">{seriesFilterHint}</span>
              )}
            </div>
          </fieldset>

          <div className="flex items-center gap-2">
            <label htmlFor="search-sort" className="sr-only">
              Sortierung
            </label>
            <Select
              id="search-sort"
              aria-label="Ergebnisse sortieren"
              value={sortKey}
              onChange={(event) =>
                onSortChange(event.target.value as `${UiSearchSortBy}:${UiSearchSortOrder}`)
              }
              className="h-8 w-auto min-w-[170px] text-xs"
            >
              <option value="date:desc">Neueste zuerst</option>
              <option value="date:asc">Älteste zuerst</option>
              <option value="duration:desc">Längste Dauer</option>
              <option value="size:desc">Größte Datei</option>
              <option value="title:asc">Titel A–Z</option>
            </Select>
          </div>
        </div>

        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          <Input
            data-search-input="true"
            placeholder="Titel, Thema oder Sendung eingeben (z. B. Tatort, Terra X, M)…"
            value={searchQuery}
            onChange={(event) => onQueryChange(event.target.value)}
            className="flex-1"
            aria-label="Suchbegriff"
          />
          <Button type="submit" disabled={isSearching || !searchQuery.trim()}>
            <Search className="w-4 h-4" />
            {isSearching ? "Suche…" : "Suchen"}
          </Button>
        </form>

        {providerKeys.length > 0 && (
          <fieldset className="border-0 p-0 m-0 min-w-0">
            <legend className="sr-only">Quelle filtern</legend>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground mr-1">Quelle:</span>
              <Button
                type="button"
                size="xs"
                variant={selectedProvider === "" ? "default" : "outline"}
                aria-pressed={selectedProvider === ""}
                onClick={() => onProviderChange("")}
              >
                Alle Quellen
              </Button>
              {providerKeys.map((id) => (
                <Button
                  key={id}
                  type="button"
                  size="xs"
                  variant={selectedProvider === id ? "default" : "outline"}
                  aria-pressed={selectedProvider === id}
                  onClick={() => onProviderChange(id)}
                  className="tabular-nums"
                >
                  {PROVIDER_LABELS[id] ?? id.toUpperCase()} ({providerCounts[id]})
                </Button>
              ))}
            </div>
          </fieldset>
        )}

        {channels.length > 0 && (
          <fieldset className="border-0 p-0 m-0 min-w-0">
            <legend className="sr-only">Sender filtern</legend>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground mr-1">Sender:</span>
              <Button
                type="button"
                size="xs"
                variant={selectedChannel === "" ? "default" : "outline"}
                aria-pressed={selectedChannel === ""}
                onClick={() => onChannelChange("")}
              >
                Alle Sender
              </Button>
              {channels.map((ch) => (
                <Button
                  key={ch}
                  type="button"
                  size="xs"
                  variant={selectedChannel === ch ? "default" : "outline"}
                  aria-pressed={selectedChannel === ch}
                  onClick={() => onChannelChange(ch)}
                >
                  {ch}
                </Button>
              ))}
            </div>
          </fieldset>
        )}

        <div className="flex flex-wrap items-center gap-2 border-t pt-2.5 text-xs">
          <span className="inline-flex items-center gap-1 font-medium text-muted-foreground">
            <Filter className="w-3.5 h-3.5" />
            Fassung &amp; Qualität:
          </span>
          <Button
            type="button"
            size="xs"
            variant={qualityFilters.hideSpecialEditions ? "secondary" : "outline"}
            aria-pressed={qualityFilters.hideSpecialEditions}
            onClick={() =>
              onQualityFiltersChange({
                ...qualityFilters,
                hideSpecialEditions: !qualityFilters.hideSpecialEditions,
              })
            }
          >
            AD/DGS/OV ausblenden
          </Button>
          <Button
            type="button"
            size="xs"
            variant={qualityFilters.hdOnly ? "secondary" : "outline"}
            aria-pressed={qualityFilters.hdOnly}
            onClick={() =>
              onQualityFiltersChange({ ...qualityFilters, hdOnly: !qualityFilters.hdOnly })
            }
          >
            Nur HD
          </Button>
          <Select
            aria-label="Mindestdauer filtern"
            value={String(qualityFilters.minDurationMinutes)}
            onChange={(event) =>
              onQualityFiltersChange({
                ...qualityFilters,
                minDurationMinutes: Number(event.target.value) || 0,
              })
            }
            className="h-7 w-auto px-2 text-xs"
          >
            <option value="0">Dauer: Alle</option>
            <option value="15">≥ 15 Min</option>
            <option value="40">≥ 40 Min</option>
            <option value="75">≥ 75 Min</option>
          </Select>
        </div>
      </CardContent>
    </Card>
  );
}
