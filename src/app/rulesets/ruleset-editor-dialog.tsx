"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Play, Save, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ComboboxOption } from "@/components/shared/searchable-combobox";
import { apiFetch } from "@/lib/api-client";
import type { RulesetDraft } from "@/lib/ruleset-draft";
import type { InventoryTargetSeries, InventoryTargetsResponse } from "@/inventory/types";
import { RulesetEditorFields } from "./ruleset-editor-fields";
import {
  applySuggestionToForm,
  buildInitialEditorForm,
  executeRulesetDryRun,
  executeRulesetSave,
  executeRulesetSuggest,
  type RulesetEditorFormState,
} from "./ruleset-editor-form-state";
import { RulesetDryRunPreview, type DryRunResponse } from "./ruleset-json-help";
import {
  normalizeStrategy,
  safeParseFilters,
  safeParseTitleRules,
  STRATEGY_LABELS,
  type RulesetAdvancedState,
  type RulesetRecord,
} from "./ruleset-types";

interface RulesetEditorDialogProps {
  open: boolean;
  initial: RulesetRecord | null;
  draft?: RulesetDraft | null;
  template?: RulesetRecord | null;
  writesEnabled?: boolean;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}

/** Native modal `<dialog>` for creating, editing, testing, and auto-suggesting matching rulesets. */
export function RulesetEditorDialog({
  open,
  initial,
  draft = null,
  template = null,
  writesEnabled = true,
  onClose,
  onSaved,
}: RulesetEditorDialogProps) {
  const [form, setForm] = useState<RulesetEditorFormState>(() =>
    buildInitialEditorForm(initial, draft, template)
  );
  const [initialSnapshot, setInitialSnapshot] = useState(() =>
    JSON.stringify(buildInitialEditorForm(initial, draft, template))
  );
  const [jsonMode, setJsonMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);
  const [dryRun, setDryRun] = useState<DryRunResponse | null>(null);
  const [seriesTargets, setSeriesTargets] = useState<InventoryTargetSeries[]>([]);
  const [selectedArrTvdb, setSelectedArrTvdb] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  // Load lightweight Sonarr targets only for fresh manual creation (0 catalogue queries).
  useEffect(() => {
    if (!open || initial || draft || template) {
      setSeriesTargets([]);
      return;
    }
    let active = true;
    apiFetch<InventoryTargetsResponse>("/api/inventory?mode=targets&type=series")
      .then((data) => {
        if (active && data && Array.isArray(data.series)) setSeriesTargets(data.series);
      })
      .catch(() => {
        /* Optional Arr quick-pick; manual entry always works. */
      });
    return () => {
      active = false;
    };
  }, [open, initial, draft, template]);

  useEffect(() => {
    if (!open) return;
    const next = buildInitialEditorForm(initial, draft, template);
    setForm(next);
    setInitialSnapshot(JSON.stringify(next));
    setJsonMode(
      safeParseFilters(next.filters) === null || safeParseTitleRules(next.titleRegexRules) === null
    );
    setSelectedArrTvdb("");
    setFormError(null);
    setInfoNotice(null);
    setDryRun(null);
    setConfirmDiscard(false);
  }, [open, initial, draft, template]);

  const isDirty = open && JSON.stringify(form) !== initialSnapshot;
  const requestClose = useCallback(() => {
    if (saving) return;
    if (isDirty) setConfirmDiscard(true);
    else onClose();
  }, [isDirty, onClose, saving]);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else dialog.setAttribute("open", "");
    const onCancel = (e: Event) => {
      e.preventDefault();
      requestClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        requestClose();
      }
    };
    const onBackdrop = (e: MouseEvent) => {
      if (e.target === dialog) requestClose();
    };
    dialog.addEventListener("cancel", onCancel);
    dialog.addEventListener("keydown", onKeyDown);
    dialog.addEventListener("click", onBackdrop);
    return () => {
      dialog.removeEventListener("cancel", onCancel);
      dialog.removeEventListener("keydown", onKeyDown);
      dialog.removeEventListener("click", onBackdrop);
      if (dialog.open && typeof dialog.close === "function") dialog.close();
    };
  }, [open, requestClose]);

  const arrOptions = useMemo<ComboboxOption[]>(
    () =>
      seriesTargets.map((item) => ({
        value: String(item.tvdbId),
        label: item.title,
        subtitle: `TVDB ${item.tvdbId}${item.monitored ? " · Überwacht" : ""}`,
      })),
    [seriesTargets]
  );

  if (!open) return null;

  const updateForm = (patch: Partial<RulesetEditorFormState>) =>
    setForm((prev) => ({ ...prev, ...patch }));
  const updateAdvanced = (patch: Partial<RulesetAdvancedState>) =>
    setForm((prev) => ({ ...prev, advanced: { ...prev.advanced, ...patch } }));

  const toggleMode = () => {
    if (jsonMode) {
      if (!safeParseFilters(form.filters)) {
        setFormError(
          "Filter enthält ungültiges JSON — bitte korrigieren vor Wechsel in den visuellen Builder."
        );
        return;
      }
      if (!safeParseTitleRules(form.titleRegexRules)) {
        setFormError("titleRegexRules enthält ungültiges JSON — bitte korrigieren vor Wechsel.");
        return;
      }
      setFormError(null);
    }
    setJsonMode((prev) => !prev);
  };

  const handleSelectArr = (selectedValue: string) => {
    setSelectedArrTvdb(selectedValue);
    const found = seriesTargets.find((item) => String(item.tvdbId) === selectedValue);
    if (!found) return;
    updateForm({
      tvdbId: String(found.tvdbId),
      showName: found.title,
      topic: form.topic.trim() ? form.topic : found.title,
    });
  };

  const handleDryRun = async () => {
    setFormError(null);
    setInfoNotice(null);
    setDryRun(null);
    setTesting(true);
    try {
      setDryRun(await executeRulesetDryRun(form));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Katalog-Test fehlgeschlagen.");
    } finally {
      setTesting(false);
    }
  };

  const handleSuggest = async () => {
    setFormError(null);
    setInfoNotice(null);
    setSuggesting(true);
    try {
      const data = await executeRulesetSuggest(form);
      if (!data.found || !data.suggestion) {
        setInfoNotice(
          data.message ?? "Keine passenden Katalogeinträge für eine Muster-Analyse gefunden."
        );
        return;
      }
      setForm((prev) => applySuggestionToForm(prev, data.suggestion!));
      if (data.preview) setDryRun({ topic: data.suggestion.topic, ...data.preview });
      setInfoNotice(
        `Muster-Vorschlag (${STRATEGY_LABELS[normalizeStrategy(data.suggestion.matchingStrategy)]}) übernommen.`
      );
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Muster-Vorschlag fehlgeschlagen.");
    } finally {
      setSuggesting(false);
    }
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!writesEnabled || saving) return;
    setFormError(null);
    setSaving(true);
    try {
      await executeRulesetSave(form, initial ? initial.id : null);
      await onSaved();
      onClose();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Speichern fehlgeschlagen.");
    } finally {
      setSaving(false);
    }
  };

  const dialogTitle = initial
    ? "Ruleset bearbeiten"
    : template
      ? "Ruleset-Vorlage übernehmen"
      : "Neues Ruleset erstellen";

  return (
    <dialog
      ref={dialogRef}
      className="m-auto w-[min(56rem,calc(100vw-2rem))] max-h-[90vh] overflow-hidden rounded-lg border border-border bg-background p-0 text-foreground shadow-xl backdrop:bg-black/55"
      aria-modal="true"
      aria-labelledby="ruleset-dialog-title"
    >
      <form onSubmit={(event) => void handleSave(event)} className="flex max-h-[90vh] flex-col">
        <div className="shrink-0 flex items-center justify-between gap-2 border-b bg-background px-6 py-4">
          <h2 id="ruleset-dialog-title" className="text-lg font-semibold">
            {dialogTitle}
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={requestClose}
            aria-label="Schließen"
          >
            <X className="w-4 h-4" />
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          <RulesetEditorFields
            form={form}
            jsonMode={jsonMode}
            suggesting={suggesting}
            busy={testing || saving}
            arrOptions={!initial && !draft && !template ? arrOptions : []}
            selectedArrTvdb={selectedArrTvdb}
            onSelectArr={handleSelectArr}
            onUpdateForm={updateForm}
            onUpdateAdvanced={updateAdvanced}
            onToggleMode={toggleMode}
            onSuggest={() => void handleSuggest()}
          />
          {infoNotice && (
            <p className="rounded-md border border-status-info-border bg-status-info-surface px-3 py-2 text-xs text-status-info">
              {infoNotice}
            </p>
          )}
          {formError && (
            <p
              role="alert"
              className="rounded-md border border-status-error-border bg-status-error-surface px-3 py-2 text-sm text-status-error"
            >
              {formError}
            </p>
          )}
          {dryRun && <RulesetDryRunPreview dryRun={dryRun} />}
        </div>

        <div className="shrink-0 border-t bg-background px-6 py-3.5 space-y-2.5">
          {confirmDiscard && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-warning-border bg-status-warning-surface px-3 py-2 text-xs text-status-warning"
            >
              <span className="font-medium">Ungespeicherte Änderungen verwerfen?</span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => setConfirmDiscard(false)}
                >
                  Weiter bearbeiten
                </Button>
                <Button type="button" size="xs" variant="destructive" onClick={onClose}>
                  Änderungen verwerfen
                </Button>
              </div>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => void handleDryRun()}
              disabled={testing || saving}
            >
              {testing ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Play className="w-4 h-4" />
              )}
              Gegen Katalog testen
            </Button>
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" onClick={requestClose} disabled={saving}>
                Abbrechen
              </Button>
              <Button
                type="submit"
                disabled={saving || !writesEnabled}
                title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
              >
                {saving ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Save className="w-4 h-4" />
                )}
                Speichern
              </Button>
            </div>
          </div>
        </div>
      </form>
    </dialog>
  );
}
