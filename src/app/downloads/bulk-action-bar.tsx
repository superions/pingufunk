"use client";

import { Pause, Play, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";

interface QueueBulkActionBarProps {
  selectedCount: number;
  categories: string[];
  disabled: boolean;
  onPauseSelected: () => void;
  onResumeSelected: () => void;
  onPrioritySelected: (priority: -1 | 0 | 1 | 2) => void;
  onCategorySelected: (category: string) => void;
  onDeleteSelected: () => void;
  onClearSelection: () => void;
}

/** Contextual multi-select toolbar for active Queue operations. */
export function QueueBulkActionBar({
  selectedCount,
  categories,
  disabled,
  onPauseSelected,
  onResumeSelected,
  onPrioritySelected,
  onCategorySelected,
  onDeleteSelected,
  onClearSelection,
}: QueueBulkActionBarProps) {
  if (selectedCount === 0) return null;

  return (
    <section
      aria-label="Massenaktionen für ausgewählte Queue-Einträge"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-info-border bg-status-info-surface px-3 py-2 text-xs"
    >
      <span className="font-semibold text-status-info tabular-nums">
        {selectedCount} {selectedCount === 1 ? "Auftrag" : "Aufträge"} ausgewählt
      </span>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={disabled}
          onClick={onPauseSelected}
        >
          <Pause className="h-3.5 w-3.5" />
          Pausieren
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={disabled}
          onClick={onResumeSelected}
        >
          <Play className="h-3.5 w-3.5" />
          Fortsetzen
        </Button>
        <Select
          aria-label="Priorität für Auswahl setzen"
          defaultValue=""
          disabled={disabled}
          className="h-7 w-auto px-2 text-xs"
          onChange={(event) => {
            if (!event.target.value) return;
            onPrioritySelected(Number(event.target.value) as -1 | 0 | 1 | 2);
            event.target.value = "";
          }}
        >
          <option value="">Priorität setzen…</option>
          <option value="-1">Niedrig</option>
          <option value="0">Normal</option>
          <option value="1">Hoch</option>
          <option value="2">Sofort</option>
        </Select>
        {categories.length > 0 && (
          <Select
            aria-label="Kategorie für Auswahl setzen"
            defaultValue=""
            disabled={disabled}
            className="h-7 w-auto px-2 text-xs"
            onChange={(event) => {
              if (!event.target.value) return;
              onCategorySelected(event.target.value);
              event.target.value = "";
            }}
          >
            <option value="">Kategorie setzen…</option>
            {categories.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </Select>
        )}
        <Button
          type="button"
          size="xs"
          variant="destructive"
          disabled={disabled}
          onClick={onDeleteSelected}
        >
          <Trash2 className="h-3.5 w-3.5" />
          Entfernen
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={onClearSelection}
          aria-label="Auswahl aufheben"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
    </section>
  );
}

interface HistoryBulkActionBarProps {
  selectedCount: number;
  disabled: boolean;
  onDeleteSelected: () => void;
  onClearSelection: () => void;
}

/** Contextual multi-select toolbar for History deletion. */
export function HistoryBulkActionBar({
  selectedCount,
  disabled,
  onDeleteSelected,
  onClearSelection,
}: HistoryBulkActionBarProps) {
  if (selectedCount === 0) return null;

  return (
    <section
      aria-label="Massenaktionen für ausgewählte History-Einträge"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-info-border bg-status-info-surface px-3 py-2 text-xs"
    >
      <span className="font-semibold text-status-info tabular-nums">
        {selectedCount} {selectedCount === 1 ? "Eintrag" : "Einträge"} ausgewählt
      </span>
      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="destructive"
          disabled={disabled}
          onClick={onDeleteSelected}
        >
          <Trash2 className="h-3.5 w-3.5" />
          Auswahl löschen
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={onClearSelection}
          aria-label="Auswahl aufheben"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
    </section>
  );
}
