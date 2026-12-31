"use client";

import { Download, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";

export type BatchQualityChoice = "best" | "hd" | "sd" | "low";

interface SearchBatchBarProps {
  selectedCount: number;
  totalVisibleCount: number;
  allVisibleSelected: boolean;
  categories: string[];
  batchCategory: string;
  batchQuality: BatchQualityChoice;
  writesEnabled: boolean;
  busy: boolean;
  onToggleSelectAll: () => void;
  onBatchCategoryChange: (cat: string) => void;
  onBatchQualityChange: (quality: BatchQualityChoice) => void;
  onBatchEnqueue: () => void;
  onClearSelection: () => void;
}

/** Multi-select batch-enqueue bar for `/search` with shared category and quality target. */
export function SearchBatchBar({
  selectedCount,
  totalVisibleCount,
  allVisibleSelected,
  categories,
  batchCategory,
  batchQuality,
  writesEnabled,
  busy,
  onToggleSelectAll,
  onBatchCategoryChange,
  onBatchQualityChange,
  onBatchEnqueue,
  onClearSelection,
}: SearchBatchBarProps) {
  if (totalVisibleCount === 0) return null;

  return (
    <section
      aria-label="Batch-Auswahl für Suchergebnisse"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3.5 py-2.5 text-xs"
    >
      <label className="flex items-center gap-2 font-medium cursor-pointer">
        <input
          type="checkbox"
          className="h-4 w-4 rounded border cursor-pointer"
          checked={allVisibleSelected}
          onChange={onToggleSelectAll}
        />
        <span className="tabular-nums">
          {selectedCount > 0
            ? `${selectedCount} von ${totalVisibleCount} ausgewählt`
            : `Alle ${totalVisibleCount} Ergebnisse auswählen`}
        </span>
      </label>

      {selectedCount > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Select
            aria-label="Gemeinsame Kategorie für Batch-Download"
            value={batchCategory}
            disabled={busy}
            onChange={(event) => onBatchCategoryChange(event.target.value)}
            className="h-7 w-auto px-2 text-xs"
          >
            {categories.map((cat) => (
              <option key={cat} value={cat}>
                Kategorie: {cat}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Gemeinsame Qualität für Batch-Download"
            value={batchQuality}
            disabled={busy}
            onChange={(event) => onBatchQualityChange(event.target.value as BatchQualityChoice)}
            className="h-7 w-auto px-2 text-xs"
          >
            <option value="best">Qualität: Beste verfügbar</option>
            <option value="hd">Qualität: HD</option>
            <option value="sd">Qualität: SD</option>
            <option value="low">Qualität: Kompakt</option>
          </Select>
          <Button
            type="button"
            size="xs"
            disabled={!writesEnabled || busy}
            onClick={onBatchEnqueue}
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            {selectedCount} einreihen
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label="Batch-Auswahl aufheben"
            onClick={onClearSelection}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
    </section>
  );
}
