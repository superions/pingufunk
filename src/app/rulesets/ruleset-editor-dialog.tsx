"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, Loader2, Play, Save, X, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  CANONICAL_MATCHING_STRATEGIES,
  type CanonicalMatchingStrategy,
  type RulesetDryRunCandidate,
} from "@/matching/ruleset-eval";
import type { RulesetDraft } from "@/lib/ruleset-draft";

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

interface DryRunResponse {
  topic: string;
  totalEvaluated: number;
  matchedCount: number;
  rejectedCount: number;
  candidates: RulesetDryRunCandidate[];
}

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

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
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
      const res = await fetch("/api/rulesets/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topic: topic.trim(),
          matchingStrategy,
          seasonRegex,
          episodeRegex,
          filters: parsedFilters,
          titleRegexRules: parsedRules,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setDryRun(data as DryRunResponse);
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
      const res = await fetch("/api/rulesets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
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
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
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
      open
      className="fixed inset-0 z-50 m-0 flex h-full w-full max-h-none max-w-none items-center justify-center border-0 bg-black/50 p-4 overflow-y-auto"
      aria-modal="true"
      aria-labelledby="ruleset-dialog-title"
    >
      <div className="w-full max-w-3xl rounded-lg border bg-background shadow-lg max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between border-b px-6 py-4">
          <h2 id="ruleset-dialog-title" className="text-lg font-semibold">
            {initial ? "Ruleset bearbeiten" : "Neues Ruleset erstellen"}
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Schließen"
          >
            <X className="w-4 h-4" />
          </Button>
        </div>

        <form onSubmit={(event) => void handleSave(event)} className="p-6 space-y-4">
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

          {dryRun && (
            <div className="rounded-md border bg-muted/30 p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="font-medium">
                  Dry-Run für &quot;{dryRun.topic}&quot; ({dryRun.totalEvaluated} Katalog-Einträge)
                </span>
                <div className="flex gap-1.5">
                  <Badge variant="default">{dryRun.matchedCount} Treffer</Badge>
                  <Badge variant="outline">{dryRun.rejectedCount} Abgelehnt</Badge>
                </div>
              </div>
              {dryRun.candidates.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Keine Katalog-Einträge für dieses Topic gefunden.
                </p>
              ) : (
                <div className="max-h-52 overflow-y-auto divide-y rounded border bg-background text-xs">
                  {dryRun.candidates.map((cand, idx) => (
                    <div
                      key={`${cand.channel}-${cand.title}-${idx}`}
                      className="flex items-start justify-between gap-2 px-3 py-2"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5">
                          {cand.matched ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          ) : (
                            <XCircle className="w-3.5 h-3.5 text-destructive shrink-0" />
                          )}
                          <Badge variant="outline" className="text-[11px]">
                            {cand.channel}
                          </Badge>
                          <span className="font-medium truncate">{cand.title}</span>
                        </div>
                        {cand.rejectionReason && (
                          <p className="text-destructive pl-5">{cand.rejectionReason}</p>
                        )}
                      </div>
                      <div className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {cand.season !== null && cand.episode !== null
                          ? `S${String(cand.season).padStart(2, "0")}E${String(cand.episode).padStart(2, "0")}`
                          : cand.absoluteEpisode !== null
                            ? `#${cand.absoluteEpisode}`
                            : cand.extractedAirDate
                              ? cand.extractedAirDate
                              : cand.extractedTitle
                                ? cand.extractedTitle.slice(0, 32)
                                : "–"}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </form>
      </div>
    </dialog>
  );
}
