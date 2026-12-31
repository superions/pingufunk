"use client";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";

interface DownloadsFilterState {
  search: string;
  category: string;
  status: string;
}

interface DownloadsFilterBarProps {
  draft: DownloadsFilterState;
  filter: DownloadsFilterState;
  categories: string[];
  onDraftChange: (next: DownloadsFilterState) => void;
  onApply: () => void;
  onReset: () => void;
}

/** Filter bar for Queue/History with native Select controls and explicit unapplied-draft badge. */
export function DownloadsFilterBar({
  draft,
  filter,
  categories,
  onDraftChange,
  onApply,
  onReset,
}: DownloadsFilterBarProps) {
  const dirty =
    draft.search !== filter.search ||
    draft.category !== filter.category ||
    draft.status !== filter.status;

  return (
    <form
      className="flex flex-wrap items-end gap-3 rounded-lg border bg-card p-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        onApply();
      }}
    >
      <div className="space-y-1 flex-1 min-w-[200px]">
        <label htmlFor="download-search" className="text-xs font-medium text-muted-foreground">
          Name enthält
        </label>
        <Input
          id="download-search"
          data-search-input="true"
          placeholder="Titel oder Episode filtern…"
          maxLength={200}
          value={draft.search}
          onChange={(event) => onDraftChange({ ...draft, search: event.target.value })}
        />
      </div>
      <div className="space-y-1 min-w-[170px]">
        <label htmlFor="download-category" className="text-xs font-medium text-muted-foreground">
          Kategorie
        </label>
        <Select
          id="download-category"
          value={draft.category}
          onChange={(event) => onDraftChange({ ...draft, category: event.target.value })}
        >
          <option value="">Alle Kategorien</option>
          {categories.map((cat) => (
            <option key={cat} value={cat}>
              {cat}
            </option>
          ))}
        </Select>
      </div>
      <div className="space-y-1 min-w-[160px]">
        <label htmlFor="download-status" className="text-xs font-medium text-muted-foreground">
          History-Status
        </label>
        <Select
          id="download-status"
          value={draft.status}
          onChange={(event) => onDraftChange({ ...draft, status: event.target.value })}
        >
          <option value="">Alle</option>
          <option value="Completed">Abgeschlossen</option>
          <option value="Failed">Fehlgeschlagen</option>
        </Select>
      </div>
      <div className="flex items-center gap-2">
        <Button type="submit" variant={dirty ? "default" : "outline"} size="sm">
          Filtern
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onReset}>
          Zurücksetzen
        </Button>
        {dirty && <Badge variant="warning">Filter nicht angewendet</Badge>}
      </div>
    </form>
  );
}
