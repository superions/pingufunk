"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { SearchableCombobox, type ComboboxOption } from "@/components/shared/searchable-combobox";
import { apiFetch } from "@/lib/api-client";
import type { MatchExplainResult } from "@/matching/explain";
import type { InventoryTargetsResponse } from "@/inventory/types";
import { MatchDebuggerResults } from "./match-debugger-results";

interface InventoryQuickOption {
  value: string;
  kind: "series" | "movie";
  id: number;
  label: string;
  subtitle: string;
}

export interface MatchDebuggerInitialTarget {
  kind: "series" | "movie";
  id: number;
  season?: number;
  episode?: number;
}

interface MatchDebuggerProps {
  initialTarget?: MatchDebuggerInitialTarget | null;
}

function syncMatchUrl(
  kind: "series" | "movie",
  id: number,
  season?: number,
  episode?: number
): void {
  const params = new URLSearchParams();
  params.set("tab", "match");
  params.set("kind", kind);
  if (kind === "series") {
    params.set("tvdbId", String(id));
    if (season !== undefined) params.set("season", String(season));
    if (episode !== undefined) params.set("episode", String(episode));
  } else {
    params.set("tmdbId", String(id));
  }
  window.history.replaceState(
    window.history.state,
    "",
    `${window.location.pathname}?${params.toString()}`
  );
}

/** Interactive zero-write Match-Debugger with Arr SearchableCombobox, AbortController, and URL sync. */
export function MatchDebugger({ initialTarget = null }: MatchDebuggerProps) {
  const [kind, setKind] = useState<"series" | "movie">("series");
  const [idInput, setIdInput] = useState("");
  const [seasonInput, setSeasonInput] = useState("");
  const [episodeInput, setEpisodeInput] = useState("");
  const [quickOptions, setQuickOptions] = useState<InventoryQuickOption[]>([]);
  const [selectedQuick, setSelectedQuick] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<MatchExplainResult | null>(null);
  const autoRanKeyRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    let active = true;
    apiFetch<InventoryTargetsResponse>("/api/inventory?mode=targets")
      .then((data) => {
        if (!active || !data) return;
        const options: InventoryQuickOption[] = [
          ...(data.series ?? []).map((s) => ({
            value: `series:${s.tvdbId}`,
            kind: "series" as const,
            id: s.tvdbId,
            label: s.title,
            subtitle: `Serie · TVDB ${s.tvdbId}`,
          })),
          ...(data.movies ?? []).map((m) => ({
            value: `movie:${m.tmdbId}`,
            kind: "movie" as const,
            id: m.tmdbId,
            label: `${m.title}${m.year ? ` (${m.year})` : ""}`,
            subtitle: `Film · TMDB ${m.tmdbId}`,
          })),
        ];
        setQuickOptions(options);
      })
      .catch(() => {
        /* Inventory selector is optional; manual ID entry always works. */
      });
    return () => {
      active = false;
    };
  }, []);

  const comboboxOptions = useMemo<ComboboxOption[]>(
    () =>
      quickOptions.map((o) => ({
        value: o.value,
        label: o.label,
        subtitle: o.subtitle,
      })),
    [quickOptions]
  );

  const handleSelectQuick = (value: string) => {
    setSelectedQuick(value);
    const found = quickOptions.find((o) => o.value === value);
    if (!found) return;
    setKind(found.kind);
    setIdInput(String(found.id));
    setSeasonInput("");
    setEpisodeInput("");
  };

  const executeExplain = useCallback(
    async (
      targetKind: "series" | "movie",
      rawId: string,
      rawSeason: string,
      rawEpisode: string
    ) => {
      const numericId = Number.parseInt(rawId.trim(), 10);
      if (!Number.isInteger(numericId) || numericId <= 0) {
        setError(
          `Bitte eine gültige positive ${targetKind === "series" ? "TVDB" : "TMDB"}-ID eingeben.`
        );
        return;
      }

      let season: number | undefined;
      let episode: number | undefined;
      const body: Record<string, unknown> =
        targetKind === "series"
          ? { kind: "series", tvdbId: numericId }
          : { kind: "movie", tmdbId: numericId };

      if (targetKind === "series") {
        if (rawSeason.trim() !== "") {
          const parsed = Number.parseInt(rawSeason.trim(), 10);
          if (!Number.isInteger(parsed) || parsed < 0) {
            setError("Staffel muss eine ganze Zahl ≥ 0 sein.");
            return;
          }
          season = parsed;
          body.season = parsed;
        }
        if (rawEpisode.trim() !== "") {
          const parsed = Number.parseInt(rawEpisode.trim(), 10);
          if (!Number.isInteger(parsed) || parsed < 0) {
            setError("Episode muss eine ganze Zahl ≥ 0 sein.");
            return;
          }
          episode = parsed;
          body.episode = parsed;
        }
      }

      syncMatchUrl(targetKind, numericId, season, episode);
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setRunning(true);
      setError(null);
      try {
        const data = await apiFetch<MatchExplainResult>("/api/diagnostics/match-explain", {
          method: "POST",
          body,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setResult(data);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Match-Diagnose fehlgeschlagen.");
        setResult(null);
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        if (!controller.signal.aborted) setRunning(false);
      }
    },
    []
  );

  // One-shot auto-run when opened via bookmark or deep-link from /shows (read-only dry-run).
  useEffect(() => {
    if (!initialTarget) return;
    const key = JSON.stringify(initialTarget);
    if (autoRanKeyRef.current === key) return;
    autoRanKeyRef.current = key;
    const idStr = String(initialTarget.id);
    const seasonStr = initialTarget.season !== undefined ? String(initialTarget.season) : "";
    const episodeStr = initialTarget.episode !== undefined ? String(initialTarget.episode) : "";
    setKind(initialTarget.kind);
    setIdInput(idStr);
    setSeasonInput(seasonStr);
    setEpisodeInput(episodeStr);
    void executeExplain(initialTarget.kind, idStr, seasonStr, episodeStr);
  }, [initialTarget, executeExplain]);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle as="h2">Interaktiver Match-Debugger (Dry-Run)</CardTitle>
          <CardDescription>
            Simuliert die komplette Matching-Pipeline rein lesend (0 DB-Writes, 0 Downloads — auch
            im Wartungsmodus) und erklärt für jeden Katalog-Kandidaten Treffer oder Ablehnungsgrund.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void executeExplain(kind, idInput, seasonInput, episodeInput);
            }}
            className="space-y-4"
          >
            {comboboxOptions.length > 0 && (
              <div className="space-y-1.5">
                <span className="text-sm font-medium block">
                  Aus überwachtem Bestand übernehmen (optional)
                </span>
                <SearchableCombobox
                  ariaLabel="Aus überwachtem Bestand übernehmen (optional)"
                  placeholder="Serie oder Film nach Titel oder TVDB/TMDB-ID suchen…"
                  options={comboboxOptions}
                  value={selectedQuick}
                  onChange={handleSelectQuick}
                />
              </div>
            )}

            <div className="flex flex-wrap items-end gap-3">
              <fieldset className="space-y-1 border-0 p-0 m-0 min-w-0">
                <legend className="text-sm font-medium block mb-1">Medientyp</legend>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={kind === "series" ? "default" : "outline"}
                    onClick={() => setKind("series")}
                  >
                    Serie (TVDB)
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={kind === "movie" ? "default" : "outline"}
                    onClick={() => setKind("movie")}
                  >
                    Film (TMDB)
                  </Button>
                </div>
              </fieldset>

              <div className="space-y-1 w-40">
                <label htmlFor="match-id-input" className="text-sm font-medium">
                  {kind === "series" ? "TVDB-ID" : "TMDB-ID"}
                </label>
                <Input
                  id="match-id-input"
                  inputMode="numeric"
                  placeholder={kind === "series" ? "z. B. 81189" : "z. B. 550"}
                  value={idInput}
                  onChange={(event) => setIdInput(event.target.value)}
                />
              </div>

              {kind === "series" && (
                <>
                  <div className="space-y-1 w-24">
                    <label htmlFor="match-season-input" className="text-sm font-medium">
                      Staffel
                    </label>
                    <Input
                      id="match-season-input"
                      inputMode="numeric"
                      placeholder="alle"
                      value={seasonInput}
                      onChange={(event) => setSeasonInput(event.target.value)}
                    />
                  </div>
                  <div className="space-y-1 w-24">
                    <label htmlFor="match-episode-input" className="text-sm font-medium">
                      Episode
                    </label>
                    <Input
                      id="match-episode-input"
                      inputMode="numeric"
                      placeholder="alle"
                      value={episodeInput}
                      onChange={(event) => setEpisodeInput(event.target.value)}
                    />
                  </div>
                </>
              )}

              <Button type="submit" disabled={running}>
                {running ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Play className="w-4 h-4" />
                )}
                Dry-Run starten
              </Button>
            </div>

            {error && (
              <p role="alert" className="text-sm text-status-error">
                {error}
              </p>
            )}
          </form>
        </CardContent>
      </Card>

      {result && <MatchDebuggerResults result={result} />}
    </div>
  );
}
