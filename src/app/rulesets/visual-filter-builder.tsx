"use client";

import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { MatchType, type Filter } from "@/types";

const FILTER_ATTRIBUTES: ReadonlyArray<{ value: Filter["attribute"]; label: string }> = [
  { value: "channel", label: "Sender (channel)" },
  { value: "topic", label: "Topic" },
  { value: "title", label: "Titel (title)" },
  { value: "description", label: "Beschreibung" },
  { value: "duration", label: "Dauer (Minuten)" },
  { value: "size", label: "Größe (Bytes)" },
  { value: "timestamp", label: "Zeitstempel" },
  { value: "url_website", label: "Mediathek-URL" },
  { value: "url_video", label: "Video-URL (SD)" },
  { value: "url_video_hd", label: "Video-URL (HD)" },
  { value: "url_video_low", label: "Video-URL (Low)" },
];

const FILTER_OPERATORS: ReadonlyArray<{ value: MatchType; label: string }> = [
  { value: MatchType.ExactMatch, label: "ist exakt" },
  { value: MatchType.NotExactMatch, label: "ist nicht exakt" },
  { value: MatchType.Contains, label: "enthält" },
  { value: MatchType.NotContains, label: "enthält nicht" },
  { value: MatchType.Regex, label: "passt auf Regex" },
  { value: MatchType.NotRegex, label: "passt nicht auf Regex" },
  { value: MatchType.GreaterThan, label: "größer als (>)" },
  { value: MatchType.LessThan, label: "kleiner als (<)" },
];

const NUMERIC_OPERATORS = new Set<MatchType>([MatchType.GreaterThan, MatchType.LessThan]);

interface VisualFilterBuilderProps {
  filters: Filter[];
  onChange: (next: Filter[]) => void;
  disabled?: boolean;
}

/** Structured row editor for Ruleset `Filter[]` supporting positive, negative, and numeric operators. */
export function VisualFilterBuilder({
  filters,
  onChange,
  disabled = false,
}: VisualFilterBuilderProps) {
  const addFilter = () =>
    onChange([...filters, { attribute: "channel", type: MatchType.ExactMatch, value: "" }]);

  const updateRow = (index: number, patch: Partial<Filter>) => {
    const next = filters.map((row, idx) => (idx === index ? { ...row, ...patch } : row));
    onChange(next);
  };

  const removeRow = (index: number) => onChange(filters.filter((_, idx) => idx !== index));

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">Filter-Regeln ({filters.length})</span>
        <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={addFilter}>
          <Plus className="w-3.5 h-3.5" />
          Filter hinzufügen
        </Button>
      </div>

      {filters.length === 0 ? (
        <p className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">
          Keine Filter definiert — alle Katalog-Einträge dieses Topics werden ausgewertet.
        </p>
      ) : (
        <div className="space-y-2">
          {filters.map((row, idx) => {
            const isNumeric = NUMERIC_OPERATORS.has(row.type);
            return (
              <div
                key={`filter-row-${idx}`}
                className="grid grid-cols-1 sm:grid-cols-[155px_155px_1fr_auto_auto] items-center gap-2 rounded-md border bg-muted/20 p-2"
              >
                <Select
                  aria-label={`Filter ${idx + 1} Attribut`}
                  value={row.attribute}
                  disabled={disabled}
                  onChange={(event) =>
                    updateRow(idx, { attribute: event.target.value as Filter["attribute"] })
                  }
                  className="h-8 text-xs"
                >
                  {FILTER_ATTRIBUTES.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </Select>

                <Select
                  aria-label={`Filter ${idx + 1} Operator`}
                  value={row.type}
                  disabled={disabled}
                  onChange={(event) => updateRow(idx, { type: event.target.value as MatchType })}
                  className="h-8 text-xs"
                >
                  {FILTER_OPERATORS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </Select>

                <Input
                  aria-label={`Filter ${idx + 1} Wert`}
                  value={String(row.value ?? "")}
                  disabled={disabled}
                  inputMode={isNumeric ? "decimal" : undefined}
                  placeholder={isNumeric ? "z. B. 25" : "Wert oder Muster…"}
                  onChange={(event) => updateRow(idx, { value: event.target.value })}
                  className="h-8 text-xs font-mono"
                />

                {!isNumeric ? (
                  <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground whitespace-nowrap px-1 cursor-pointer">
                    <input
                      type="checkbox"
                      aria-label={`Filter ${idx + 1} Groß-/Kleinschreibung ignorieren`}
                      checked={Boolean(row.caseInsensitive)}
                      disabled={disabled}
                      onChange={(event) =>
                        updateRow(idx, { caseInsensitive: event.target.checked || undefined })
                      }
                      className="h-3.5 w-3.5 rounded border cursor-pointer"
                    />
                    i-Flag
                  </label>
                ) : (
                  <span className="text-[11px] text-muted-foreground px-1">num.</span>
                )}

                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  disabled={disabled}
                  aria-label={`Filter ${idx + 1} entfernen`}
                  onClick={() => removeRow(idx)}
                >
                  <Trash2 className="w-3.5 h-3.5 text-status-error" />
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
