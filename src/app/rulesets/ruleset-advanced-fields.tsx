"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import type { RulesetExtractField } from "@/types";
import {
  EXTRACT_FIELD_LABELS,
  safeParseSeasonMap,
  type RulesetAdvancedState,
} from "./ruleset-types";

interface RulesetAdvancedFieldsProps {
  value: RulesetAdvancedState;
  onChange: (patch: Partial<RulesetAdvancedState>) => void;
  disabled?: boolean;
}

function countNonDefaultAdvanced(value: RulesetAdvancedState): number {
  let count = 0;
  if (value.priority.trim() !== "" && value.priority.trim() !== "0") count++;
  if (value.extractField !== "title") count++;
  if (value.seasonOffset.trim() !== "" && value.seasonOffset.trim() !== "0") count++;
  if (value.episodeOffset.trim() !== "" && value.episodeOffset.trim() !== "0") count++;
  if (value.staticSeason.trim() !== "") count++;
  const trimmedMap = value.seasonMapJson.trim();
  if (trimmedMap !== "" && trimmedMap !== "{}") count++;
  return count;
}

/** Collapsible power-user section for offsets, static season, seasonMap, extractField, and priority. */
export function RulesetAdvancedFields({
  value,
  onChange,
  disabled = false,
}: RulesetAdvancedFieldsProps) {
  const activeCount = countNonDefaultAdvanced(value);
  const [open, setOpen] = useState(activeCount > 0);
  const seasonMapValid = safeParseSeasonMap(value.seasonMapJson) !== null;

  return (
    <details
      open={open || activeCount > 0}
      onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
      className="rounded-md border bg-muted/20 px-4 py-3"
    >
      <summary className="flex cursor-pointer items-center justify-between gap-2 text-sm font-medium select-none">
        <span>
          Erweiterte Optionen (Offsets, feste Staffel, seasonMap, Extraktionsfeld, Priorität)
        </span>
        {activeCount > 0 && (
          <Badge
            variant="outline"
            className="border-status-info-border bg-status-info-surface text-status-info text-[11px] tabular-nums"
          >
            {activeCount} aktiv
          </Badge>
        )}
      </summary>

      <div className="mt-4 space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="space-y-1">
            <label htmlFor="rs-priority" className="text-xs font-medium">
              Priorität (-1000..1000)
            </label>
            <Input
              id="rs-priority"
              inputMode="numeric"
              disabled={disabled}
              value={value.priority}
              onChange={(event) => onChange({ priority: event.target.value })}
              placeholder="0"
              className="h-8 text-xs font-mono tabular-nums"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="rs-extract-field" className="text-xs font-medium">
              Extraktionsfeld
            </label>
            <Select
              id="rs-extract-field"
              disabled={disabled}
              value={value.extractField}
              onChange={(event) =>
                onChange({ extractField: event.target.value as RulesetExtractField })
              }
              className="h-8 text-xs"
            >
              {(Object.keys(EXTRACT_FIELD_LABELS) as RulesetExtractField[]).map((field) => (
                <option key={field} value={field}>
                  {EXTRACT_FIELD_LABELS[field]}
                </option>
              ))}
            </Select>
          </div>

          <div className="space-y-1">
            <label htmlFor="rs-season-offset" className="text-xs font-medium">
              Staffel-Offset
            </label>
            <Input
              id="rs-season-offset"
              inputMode="numeric"
              disabled={disabled}
              value={value.seasonOffset}
              onChange={(event) => onChange({ seasonOffset: event.target.value })}
              placeholder="0"
              className="h-8 text-xs font-mono tabular-nums"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="rs-episode-offset" className="text-xs font-medium">
              Episoden-Offset
            </label>
            <Input
              id="rs-episode-offset"
              inputMode="numeric"
              disabled={disabled}
              value={value.episodeOffset}
              onChange={(event) => onChange({ episodeOffset: event.target.value })}
              placeholder="0"
              className="h-8 text-xs font-mono tabular-nums"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-[180px_1fr] gap-3">
          <div className="space-y-1">
            <label htmlFor="rs-static-season" className="text-xs font-medium">
              Feste Staffel (optional)
            </label>
            <Input
              id="rs-static-season"
              inputMode="numeric"
              disabled={disabled}
              value={value.staticSeason}
              onChange={(event) => onChange({ staticSeason: event.target.value })}
              placeholder="leer = aus Regex"
              className="h-8 text-xs font-mono tabular-nums"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="rs-season-map" className="text-xs font-medium">
              Staffel-Zuordnung (seasonMap JSON, z. B. {`{"2024": 1}`})
            </label>
            <Input
              id="rs-season-map"
              disabled={disabled}
              aria-invalid={!seasonMapValid}
              value={value.seasonMapJson}
              onChange={(event) => onChange({ seasonMapJson: event.target.value })}
              placeholder="{}"
              className="h-8 text-xs font-mono"
            />
          </div>
        </div>
      </div>
    </details>
  );
}
