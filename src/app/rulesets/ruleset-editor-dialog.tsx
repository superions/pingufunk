"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, Play, Save, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api-client";
import { Input } from "@/components/ui/input";
import {
  CANONICAL_MATCHING_STRATEGIES,
  type CanonicalMatchingStrategy,
} from "@/matching/ruleset-eval";
import type { RulesetDraft } from "@/lib/ruleset-draft";
import type { InventoryTargetSeries, InventoryTargetsResponse } from "@/inventory/types";
import { RulesetDryRunPreview, RulesetJsonHelp, type DryRunResponse } from "./ruleset-json-help";

export interface RulesetRecord {
  id: string;
  topic: string;
  tvdbId: number;
  showName: string;
  germanName: string | null;
  matchingStrategy: string;
  filters: string;
  episodeRegex: string;
  seasonRegex: string;
  titleRegexRules: string;
  createdAt: string;
  updatedAt: string;
}

export const STRATEGY_LABELS: Record<CanonicalMatchingStrategy, string> = {
  SeasonAndEpisodeNumber: "Staffel & Episode (S+E)",
  ItemTitleExact: "Episodentitel (exakt)",
  ItemTitleIncludes: "Episodentitel (enthält)",
  ItemTitleEqualsAirdate: "Ausstrahlungsdatum (Airdate)",
  ByAbsoluteEpisodeNumber: "Absolute Episodennummer",
};

interface RulesetEditorDialogProps {
  open: boolean;
  initial: RulesetRecord | null;
  draft?: RulesetDraft | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

function normalizeInitialStrategy(raw: string | undefined): CanonicalMatchingStrategy {
  if (raw === "ByAirDate") return "ItemTitleEqualsAirdate";
  if ((CANONICAL_MATCHING_STRATEGIES as readonly string[]).includes(raw ?? "")) {
    return raw as CanonicalMatchingStrategy;
  }
  return "SeasonAndEpisodeNumber";
}

export function RulesetEditorDialog({
  open,
  initial,
  draft = null,
  onClose,
  onSaved,
}: RulesetEditorDialogProps) {
  const [topic, setTopic] = useState("");
  const [tvdbId, setTvdbId] = useState("");
  const [showName, setShowName] = useState("");
  const [germanName, setGermanName] = useState("");
  const [matchingStrategy, setMatchingStrategy] =
    useState<CanonicalMatchingStrategy>("SeasonAndEpisodeNumber");
  const [seasonRegex, setSeasonRegex] = useState("");
  const [episodeRegex, setEpisodeRegex] = useState("");
  const [filters, setFilters] = useState("[]");
  const [titleRegexRules, setTitleRegexRules] = useState("[]");

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [dryRun, setDryRun] = useState<DryRunResponse | null>(null);
  const [seriesTargets, setSeriesTargets] = useState<InventoryTargetSeries[]>([]);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  // Load lightweight Sonarr target list only when creating a manual ruleset from scratch
  // (0 catalogue queries via ?mode=targets; never fires when opened with a pre-filled draft/edit).
  useEffect(() => {
    if (!open || initial || draft) {
      setSeriesTargets([]);
      return;
    }
    let active = true;
    apiFetch<InventoryTargetsResponse>("/api/inventory?mode=targets&type=series")
      .then((data) => {
        if (!active || !data) return;
        setSeriesTargets(Array.isArray(data.series) ? data.series : []);
      })
      .catch(() => {
        /* Optional Arr quick-pick; manual entry always works. */
      });
    return () => {
      active = false;
    };
  }, [open, initial, draft]);

  // Draft pre-fills create mode only (initial === null); never attaches an id or auto-saves.
  useEffect(() => {
    if (!open) return;
    const source = initial ?? draft;
    setTopic(source?.topic ?? "");
    setTvdbId(source ? String(source.tvdbId) : "");
    setShowName(source?.showName ?? "");
    setGermanName(initial?.germanName ?? "");
    setMatchingStrategy(normalizeInitialStrategy(initial?.matchingStrategy));
    setSeasonRegex(initial ? (initial.seasonRegex ?? "") : (draft?.seasonRegex ?? ""));
    setEpisodeRegex(initial ? (initial.episodeRegex ?? "") : (draft?.episodeRegex ?? ""));
    setFilters(initial ? initial.filters || "[]" : (draft?.filtersJson ?? "[]"));
    setTitleRegexRules(initial?.titleRegexRules || "[]");
    setFormError(null);
    setDryRun(null);
  }, [open, initial, draft]);

  // Open as native modal dialog via showModal() for real focus-trap, backdrop and Escape support.
  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
    const handleCancel = (event: Event) => {
      event.preventDefault();
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    const handleBackdropClick = (event: MouseEvent) => {
      if (event.target === dialog) onClose();
    };
    dialog.addEventListener("cancel", handleCancel);
    dialog.addEventListener("keydown", handleKeyDown);
    dialog.addEventListener("click", handleBackdropClick);
    return () => {
      dialog.removeEventListener("cancel", handleCancel);
      dialog.removeEventListener("keydown", handleKeyDown);
      dialog.removeEventListener("click", handleBackdropClick);
      if (dialog.open && typeof dialog.close === "function") {
        dialog.close();
      }
    };
  }, [open, onClose]);

  if (!open) return null;

  const parseJsonField = (raw: string, label: string): unknown[] | null => {
    try {
      const parsed: unknown = JSON.parse(raw.trim() || "[]");
      if (!Array.isArray(parsed)) {
        setFormError(`${label} muss ein JSON-Array sein (z. B. []).`);
        return null;
      }
      return parsed;
    } catch {
      setFormError(`${label} enthält ungültiges JSON.`);
      return null;
    }
  };

  const handleDryRun = async () => {
    setFormError(null);
    setDryRun(null);
    if (!topic.trim()) {
      setFormError("Bitte ein Topic für den Katalog-Test eingeben.");
      return;
    }
    const parsedFilters = parseJsonField(filters, "Filter");
    if (!parsedFilters) return;
    const parsedRules = parseJsonField(titleRegexRules, "Titel-Regex-Regeln");
    if (!parsedRules) return;

    setTesting(true);
    try {
      const data = await apiFetch<DryRunResponse>("/api/rulesets/test", {
        method: "POST",
        body: {
          topic: topic.trim(),
          matchingStrategy,
          seasonRegex,
          episodeRegex,
          filters: parsedFilters,
          titleRegexRules: parsedRules,
        },
      });
      setDryRun(data);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Katalog-Test fehlgeschlagen.");
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);
    const parsedTvdbId = Number.parseInt(tvdbId.trim(), 10);
    if (!Number.isInteger(parsedTvdbId) || parsedTvdbId <= 0) {
      setFormError("Bitte eine gültige positive TVDB-ID eingeben.");
      return;
    }
    if (!topic.trim() || !showName.trim()) {
      setFormError("Topic und Show-Name sind Pflichtfelder.");
      return;
    }
    const parsedFilters = parseJsonField(filters, "Filter");
    if (!parsedFilters) return;
    const parsedRules = parseJsonField(titleRegexRules, "Titel-Regex-Regeln");
    if (!parsedRules) return;

    setSaving(true);
    try {
      await apiFetch("/api/rulesets", {
        method: "POST",
        body: {
          ...(initial ? { id: initial.id } : {}),
          topic: topic.trim(),
          tvdbId: parsedTvdbId,
          showName: showName.trim(),
          germanName: germanName.trim() || null,
          matchingStrategy,
          seasonRegex,
          episodeRegex,
          filters: parsedFilters,
          titleRegexRules: parsedRules,
        },
      });
      await onSaved();
      onClose();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Speichern fehlgeschlagen.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="m-auto w-[min(48rem,calc(100vw-2rem))] max-h-[90vh] overflow-y-auto rounded-lg border bg-background p-0 text-foreground shadow-lg backdrop:bg-black/50"
      aria-modal="true"
      aria-labelledby="ruleset-dialog-title"
    >
      <div className="flex items-center justify-between border-b px-6 py-4">
        <h2 id="ruleset-dialog-title" className="text-lg font-semibold">
          {initial ? "Ruleset bearbeiten" : "Neues Ruleset erstellen"}
        </h2>
        <Button type="button" variant="ghost" size="icon" onClick={onClose} aria-label="Schließen">
          <X className="w-4 h-4" />
        </Button>
      </div>

      <form onSubmit={(event) => void handleSave(event)} className="p-6 space-y-4">
        {!initial && !draft && seriesTargets.length > 0 && (
          <div className="space-y-1">
            <label htmlFor="rs-inventory-select" className="text-sm font-medium">
              Aus Sonarr-Bestand übernehmen (optional)
            </label>
            <select
              id="rs-inventory-select"
              className="block w-full h-9 rounded-md border border-input bg-background px-3 text-sm"
              defaultValue=""
              onChange={(event) => {
                const selectedId = Number.parseInt(event.target.value, 10);
                const found = seriesTargets.find((item) => item.tvdbId === selectedId);
                if (!found) return;
                setTvdbId(String(found.tvdbId));
                setShowName(found.title);
                if (!topic.trim()) setTopic(found.title);
              }}
            >
              <option value="">– Serie aus Arr-Bestand wählen –</option>
              {seriesTargets.map((item) => (
                <option key={item.tvdbId} value={item.tvdbId}>
                  {item.title} (TVDB {item.tvdbId})
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1">
            <label htmlFor="rs-topic" className="text-sm font-medium">
              Mediathek-Topic
            </label>
            <Input
              id="rs-topic"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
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
              value={tvdbId}
              onChange={(e) => setTvdbId(e.target.value)}
              placeholder="z. B. 83214"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="rs-show-name" className="text-sm font-medium">
              Show-Name
            </label>
            <Input
              id="rs-show-name"
              value={showName}
              onChange={(e) => setShowName(e.target.value)}
              placeholder="z. B. Tatort"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="rs-german-name" className="text-sm font-medium">
              Deutscher Name (optional)
            </label>
            <Input
              id="rs-german-name"
              value={germanName}
              onChange={(e) => setGermanName(e.target.value)}
              placeholder="optional"
            />
          </div>
        </div>

        <div className="space-y-1">
          <label htmlFor="rs-strategy" className="text-sm font-medium">
            Matching-Strategie
          </label>
          <select
            id="rs-strategy"
            className="block w-full h-9 rounded-md border border-input bg-background px-3 text-sm"
            value={matchingStrategy}
            onChange={(e) => setMatchingStrategy(e.target.value as CanonicalMatchingStrategy)}
          >
            {CANONICAL_MATCHING_STRATEGIES.map((strategy) => (
              <option key={strategy} value={strategy}>
                {STRATEGY_LABELS[strategy]} ({strategy})
              </option>
            ))}
          </select>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1">
            <label htmlFor="rs-season-regex" className="text-sm font-medium">
              seasonRegex (Capture-Gruppe 1)
            </label>
            <Input
              id="rs-season-regex"
              value={seasonRegex}
              onChange={(e) => setSeasonRegex(e.target.value)}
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
              value={episodeRegex}
              onChange={(e) => setEpisodeRegex(e.target.value)}
              placeholder="z. B. E(\d+)"
              className="font-mono text-xs"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1">
            <label htmlFor="rs-filters" className="text-sm font-medium">
              Filter (JSON-Array)
            </label>
            <textarea
              id="rs-filters"
              rows={3}
              className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs"
              value={filters}
              onChange={(e) => setFilters(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="rs-title-rules" className="text-sm font-medium">
              titleRegexRules (JSON-Array)
            </label>
            <textarea
              id="rs-title-rules"
              rows={3}
              className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs"
              value={titleRegexRules}
              onChange={(e) => setTitleRegexRules(e.target.value)}
            />
          </div>
        </div>

        <RulesetJsonHelp />

        {formError && (
          <p role="alert" className="text-sm text-destructive">
            {formError}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t">
          <Button
            type="button"
            variant="secondary"
            onClick={() => void handleDryRun()}
            disabled={testing || saving}
          >
            {testing ? (
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
            ) : (
              <Play className="w-4 h-4 mr-2" />
            )}
            Gegen Katalog testen
          </Button>

          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              Abbrechen
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : (
                <Save className="w-4 h-4 mr-2" />
              )}
              Speichern
            </Button>
          </div>
        </div>

        {dryRun && <RulesetDryRunPreview dryRun={dryRun} />}
      </form>
    </dialog>
  );
}
