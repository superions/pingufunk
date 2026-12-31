"use client";

import { Code2, Loader2, SlidersHorizontal, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { SearchableCombobox, type ComboboxOption } from "@/components/shared/searchable-combobox";
import {
  CANONICAL_MATCHING_STRATEGIES,
  type CanonicalMatchingStrategy,
} from "@/matching/ruleset-eval";
import { RulesetAdvancedFields } from "./ruleset-advanced-fields";
import type { RulesetEditorFormState } from "./ruleset-editor-form-state";
import { RulesetJsonHelp } from "./ruleset-json-help";
import {
  safeParseFilters,
  safeParseTitleRules,
  STRATEGY_LABELS,
  type RulesetAdvancedState,
} from "./ruleset-types";
import { VisualFilterBuilder } from "./visual-filter-builder";
import { VisualTitleRulesBuilder } from "./visual-title-rules-builder";

interface RulesetEditorFieldsProps {
  form: RulesetEditorFormState;
  jsonMode: boolean;
  suggesting: boolean;
  busy: boolean;
  arrOptions: ComboboxOption[];
  selectedArrTvdb: string;
  onSelectArr: (value: string) => void;
  onUpdateForm: (patch: Partial<RulesetEditorFormState>) => void;
  onUpdateAdvanced: (patch: Partial<RulesetAdvancedState>) => void;
  onToggleMode: () => void;
  onSuggest: () => void;
}

/** Body fields for RulesetEditorDialog: Arr combobox, core inputs, visual/JSON rule builders, and advanced options. */
export function RulesetEditorFields({
  form,
  jsonMode,
  suggesting,
  busy,
  arrOptions,
  selectedArrTvdb,
  onSelectArr,
  onUpdateForm,
  onUpdateAdvanced,
  onToggleMode,
  onSuggest,
}: RulesetEditorFieldsProps) {
  const visualFilters = safeParseFilters(form.filters) ?? [];
  const visualTitleRules = safeParseTitleRules(form.titleRegexRules) ?? [];

  return (
    <>
      {arrOptions.length > 0 && (
        <div className="space-y-1.5">
          <span className="text-sm font-medium block">
            Aus Sonarr-Bestand übernehmen (optional)
          </span>
          <SearchableCombobox
            ariaLabel="Aus Sonarr-Bestand übernehmen (optional)"
            placeholder="Serie nach Titel oder TVDB-ID suchen…"
            options={arrOptions}
            value={selectedArrTvdb}
            onChange={onSelectArr}
          />
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1">
          <label htmlFor="rs-topic" className="text-sm font-medium">
            Mediathek-Topic
          </label>
          <Input
            id="rs-topic"
            value={form.topic}
            onChange={(e) => onUpdateForm({ topic: e.target.value })}
            placeholder="z. B. Tatort"
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="rs-tvdb" className="text-sm font-medium">
            TVDB-ID
          </label>
          <Input
            id="rs-tvdb"
            inputMode="numeric"
            value={form.tvdbId}
            onChange={(e) => onUpdateForm({ tvdbId: e.target.value })}
            placeholder="z. B. 83214"
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="rs-show-name" className="text-sm font-medium">
            Show-Name
          </label>
          <Input
            id="rs-show-name"
            value={form.showName}
            onChange={(e) => onUpdateForm({ showName: e.target.value })}
            placeholder="z. B. Tatort"
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="rs-german-name" className="text-sm font-medium">
            Deutscher Name (optional)
          </label>
          <Input
            id="rs-german-name"
            value={form.germanName}
            onChange={(e) => onUpdateForm({ germanName: e.target.value })}
            placeholder="optional"
          />
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-[1fr_auto] items-end gap-3">
        <div className="space-y-1">
          <label htmlFor="rs-strategy" className="text-sm font-medium">
            Matching-Strategie
          </label>
          <Select
            id="rs-strategy"
            value={form.matchingStrategy}
            onChange={(e) =>
              onUpdateForm({ matchingStrategy: e.target.value as CanonicalMatchingStrategy })
            }
          >
            {CANONICAL_MATCHING_STRATEGIES.map((strategy) => (
              <option key={strategy} value={strategy}>
                {STRATEGY_LABELS[strategy]} ({strategy})
              </option>
            ))}
          </Select>
        </div>
        <Button type="button" variant="outline" disabled={suggesting || busy} onClick={onSuggest}>
          {suggesting ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Sparkles className="w-4 h-4" />
          )}
          Muster automatisch vorschlagen
        </Button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1">
          <label htmlFor="rs-season-regex" className="text-sm font-medium">
            seasonRegex (Capture-Gruppe 1)
          </label>
          <Input
            id="rs-season-regex"
            value={form.seasonRegex}
            onChange={(e) => onUpdateForm({ seasonRegex: e.target.value })}
            placeholder="z. B. S(\d+)"
            className="font-mono text-xs"
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="rs-episode-regex" className="text-sm font-medium">
            episodeRegex (Capture-Gruppe 1)
          </label>
          <Input
            id="rs-episode-regex"
            value={form.episodeRegex}
            onChange={(e) => onUpdateForm({ episodeRegex: e.target.value })}
            placeholder="z. B. E(\d+)"
            className="font-mono text-xs"
          />
        </div>
      </div>

      <div className="space-y-3 rounded-lg border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-semibold">Filter &amp; Titel-Regeln</span>
          <Button type="button" size="xs" variant="outline" onClick={onToggleMode}>
            {jsonMode ? (
              <SlidersHorizontal className="w-3.5 h-3.5" />
            ) : (
              <Code2 className="w-3.5 h-3.5" />
            )}
            {jsonMode ? "Visueller Builder" : "JSON-Expertenmodus"}
          </Button>
        </div>

        {jsonMode ? (
          <div className="space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-1">
                <label htmlFor="rs-filters" className="text-xs font-medium">
                  Filter (JSON-Array)
                </label>
                <textarea
                  id="rs-filters"
                  rows={4}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs"
                  value={form.filters}
                  onChange={(e) => onUpdateForm({ filters: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="rs-title-rules" className="text-xs font-medium">
                  titleRegexRules (JSON-Array)
                </label>
                <textarea
                  id="rs-title-rules"
                  rows={4}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs"
                  value={form.titleRegexRules}
                  onChange={(e) => onUpdateForm({ titleRegexRules: e.target.value })}
                />
              </div>
            </div>
            <RulesetJsonHelp />
          </div>
        ) : (
          <div className="space-y-4">
            <VisualFilterBuilder
              filters={visualFilters}
              onChange={(next) => onUpdateForm({ filters: JSON.stringify(next) })}
            />
            <VisualTitleRulesBuilder
              rules={visualTitleRules}
              onChange={(next) => onUpdateForm({ titleRegexRules: JSON.stringify(next) })}
            />
          </div>
        )}
      </div>

      <RulesetAdvancedFields value={form.advanced} onChange={onUpdateAdvanced} />
    </>
  );
}
