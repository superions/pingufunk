"use client";

import { AlertTriangle, Clock, Search, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";

export type AvailabilityFilter = "all" | "available" | "match_blocked" | "not_found" | "expiring";
export type MediaKindFilter = "all" | "series" | "movies";
export type InventorySortKey = "expiry" | "missing" | "title" | "year";

interface ShowsToolbarProps {
  availability: AvailabilityFilter;
  kind: MediaKindFilter;
  sortBy: InventorySortKey;
  cutoffOnly: boolean;
  searchText: string;
  senderFilter: string;
  availableSenders: string[];
  counts: {
    expiringSoon: number;
    matchBlocked: number;
    cutoffUnmet: number;
  };
  onAvailabilityChange: (next: AvailabilityFilter) => void;
  onKindChange: (next: MediaKindFilter) => void;
  onSortChange: (next: InventorySortKey) => void;
  onCutoffToggle: () => void;
  onSearchTextChange: (next: string) => void;
  onSenderFilterChange: (next: string) => void;
}

const AVAILABILITY_OPTIONS: ReadonlyArray<{ value: AvailabilityFilter; label: string }> = [
  { value: "all", label: "Alle" },
  { value: "available", label: "Verfügbar" },
  { value: "expiring", label: "Bald ablaufend (≤ 7 Tage)" },
  { value: "match_blocked", label: "Match blockiert" },
  { value: "not_found", label: "Nicht gefunden" },
];

const KIND_OPTIONS: ReadonlyArray<{ value: MediaKindFilter; label: string }> = [
  { value: "all", label: "Serien & Filme" },
  { value: "series", label: "Nur Serien" },
  { value: "movies", label: "Nur Filme" },
];

/** Filter, text-search, sender, cutoff-upgrade, and sort toolbar for `/shows` Tab 1. */
export function ShowsToolbar({
  availability,
  kind,
  sortBy,
  cutoffOnly,
  searchText,
  senderFilter,
  availableSenders,
  counts,
  onAvailabilityChange,
  onKindChange,
  onSortChange,
  onCutoffToggle,
  onSearchTextChange,
  onSenderFilterChange,
}: ShowsToolbarProps) {
  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <fieldset className="border-0 p-0 m-0 min-w-0">
            <legend className="sr-only">Verfügbarkeit filtern</legend>
            <div className="flex flex-wrap items-center gap-1.5">
              {AVAILABILITY_OPTIONS.map(({ value, label }) => {
                const count =
                  value === "expiring"
                    ? counts.expiringSoon
                    : value === "match_blocked"
                      ? counts.matchBlocked
                      : 0;
                return (
                  <Button
                    key={value}
                    type="button"
                    size="sm"
                    variant={availability === value ? "default" : "outline"}
                    aria-pressed={availability === value}
                    onClick={() => onAvailabilityChange(value)}
                  >
                    {value === "expiring" && <Clock className="w-3.5 h-3.5" />}
                    {value === "match_blocked" && <AlertTriangle className="w-3.5 h-3.5" />}
                    {label}
                    {count > 0 ? ` (${count})` : ""}
                  </Button>
                );
              })}
              <Button
                type="button"
                size="sm"
                variant={cutoffOnly ? "secondary" : "outline"}
                aria-pressed={cutoffOnly}
                onClick={onCutoffToggle}
              >
                <Sparkles className="w-3.5 h-3.5" />
                Upgrades{counts.cutoffUnmet > 0 ? ` (${counts.cutoffUnmet})` : ""}
              </Button>
            </div>
          </fieldset>

          <fieldset className="border-0 p-0 m-0 min-w-0">
            <legend className="sr-only">Medientyp filtern</legend>
            <div className="flex flex-wrap items-center gap-1.5">
              {KIND_OPTIONS.map(({ value, label }) => (
                <Button
                  key={value}
                  type="button"
                  size="sm"
                  variant={kind === value ? "secondary" : "outline"}
                  aria-pressed={kind === value}
                  onClick={() => onKindChange(value)}
                >
                  {label}
                </Button>
              ))}
            </div>
          </fieldset>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 border-t pt-3">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              data-search-input="true"
              aria-label="Gesuchten Bestand durchsuchen"
              placeholder="Titel, TVDB- oder TMDB-ID filtern…"
              value={searchText}
              onChange={(event) => onSearchTextChange(event.target.value)}
              className="pl-8"
            />
          </div>

          <Select
            aria-label="Nach Sender filtern"
            value={senderFilter}
            onChange={(event) => onSenderFilterChange(event.target.value)}
            className="w-auto min-w-[160px]"
          >
            <option value="">Alle Sender</option>
            {availableSenders.map((sender) => (
              <option key={sender} value={sender}>
                {sender}
              </option>
            ))}
          </Select>

          <Select
            aria-label="Sortierung"
            value={sortBy}
            onChange={(event) => onSortChange(event.target.value as InventorySortKey)}
            className="w-auto min-w-[180px]"
          >
            <option value="expiry">Sortierung: Ablaufdatum</option>
            <option value="missing">Sortierung: Fehlende Episoden</option>
            <option value="title">Sortierung: Titel A–Z</option>
            <option value="year">Sortierung: Jahr</option>
          </Select>
        </div>
      </CardContent>
    </Card>
  );
}
