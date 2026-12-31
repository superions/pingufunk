"use client";

import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { TitleRegexRuleType, type TitleRegexRule } from "@/types";

const RULE_FIELDS: ReadonlyArray<{ value: NonNullable<TitleRegexRule["field"]>; label: string }> = [
  { value: "title", label: "Titel" },
  { value: "topic", label: "Topic" },
  { value: "description", label: "Beschreibung" },
  { value: "channel", label: "Sender" },
  { value: "url_website", label: "URL" },
];

interface VisualTitleRulesBuilderProps {
  rules: TitleRegexRule[];
  onChange: (next: TitleRegexRule[]) => void;
  disabled?: boolean;
}

/** Structured row editor for Ruleset `titleRegexRules` (`static` / `regex` / `replace`). */
export function VisualTitleRulesBuilder({
  rules,
  onChange,
  disabled = false,
}: VisualTitleRulesBuilderProps) {
  const addRule = () =>
    onChange([...rules, { type: TitleRegexRuleType.Regex, field: "title", pattern: "" }]);

  const changeType = (index: number, nextType: TitleRegexRuleType) => {
    const next = rules.map((row, idx): TitleRegexRule => {
      if (idx !== index) return row;
      if (nextType === TitleRegexRuleType.Static) {
        return { type: TitleRegexRuleType.Static, value: row.value ?? "" };
      }
      if (nextType === TitleRegexRuleType.Replace) {
        return {
          type: TitleRegexRuleType.Replace,
          field: row.field ?? "title",
          pattern: row.pattern ?? "",
          replacement: row.replacement ?? "",
        };
      }
      return {
        type: TitleRegexRuleType.Regex,
        field: row.field ?? "title",
        pattern: row.pattern ?? "",
      };
    });
    onChange(next);
  };

  const updateRow = (index: number, patch: Partial<TitleRegexRule>) =>
    onChange(rules.map((row, idx) => (idx === index ? { ...row, ...patch } : row)));

  const removeRow = (index: number) => onChange(rules.filter((_, idx) => idx !== index));

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">Titel-Regeln ({rules.length})</span>
        <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={addRule}>
          <Plus className="w-3.5 h-3.5" />
          Titel-Regel hinzufügen
        </Button>
      </div>

      {rules.length === 0 ? (
        <p className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">
          Keine Titel-Regeln — Original-Katalogtitel wird direkt ausgewertet.
        </p>
      ) : (
        <div className="space-y-2">
          {rules.map((rule, idx) => (
            <div
              key={`title-rule-${idx}`}
              className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/20 p-2"
            >
              <Select
                aria-label={`Titel-Regel ${idx + 1} Typ`}
                value={rule.type}
                disabled={disabled}
                onChange={(event) => changeType(idx, event.target.value as TitleRegexRuleType)}
                className="h-8 w-32 text-xs"
              >
                <option value="regex">Regex-Auszug</option>
                <option value="replace">Ersetzen</option>
                <option value="static">Statischer Text</option>
              </Select>

              {rule.type === TitleRegexRuleType.Static ? (
                <Input
                  aria-label={`Titel-Regel ${idx + 1} statischer Text`}
                  value={rule.value ?? ""}
                  disabled={disabled}
                  placeholder="Fester Textbaustein…"
                  onChange={(event) => updateRow(idx, { value: event.target.value })}
                  className="h-8 flex-1 min-w-[180px] text-xs font-mono"
                />
              ) : (
                <>
                  <Select
                    aria-label={`Titel-Regel ${idx + 1} Quellfeld`}
                    value={rule.field ?? "title"}
                    disabled={disabled}
                    onChange={(event) =>
                      updateRow(idx, {
                        field: event.target.value as NonNullable<TitleRegexRule["field"]>,
                      })
                    }
                    className="h-8 w-32 text-xs"
                  >
                    {RULE_FIELDS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                  <Input
                    aria-label={`Titel-Regel ${idx + 1} Regex-Muster`}
                    value={rule.pattern ?? ""}
                    disabled={disabled}
                    placeholder="Regex (z. B. ^Tatort:\\s*(.+))"
                    onChange={(event) => updateRow(idx, { pattern: event.target.value })}
                    className="h-8 flex-1 min-w-[180px] text-xs font-mono"
                  />
                  {rule.type === TitleRegexRuleType.Replace && (
                    <Input
                      aria-label={`Titel-Regel ${idx + 1} Ersatztext`}
                      value={rule.replacement ?? ""}
                      disabled={disabled}
                      placeholder="Ersetzen durch…"
                      onChange={(event) => updateRow(idx, { replacement: event.target.value })}
                      className="h-8 w-40 text-xs font-mono"
                    />
                  )}
                </>
              )}

              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                disabled={disabled}
                aria-label={`Titel-Regel ${idx + 1} entfernen`}
                onClick={() => removeRow(idx)}
              >
                <Trash2 className="w-3.5 h-3.5 text-status-error" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
