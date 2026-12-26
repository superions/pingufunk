"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Loader2, Play, CheckCircle2, XCircle, Settings2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { buildRulesetDraftHref, detectRulesetSePreset } from "@/lib/ruleset-draft";
import type { MatchExplainResult } from "@/matching/explain";
import type { InventoryAvailabilityResponse } from "@/orchestration/availability";

interface InventoryQuickOption {
  value: string;
  kind: "series" | "movie";
  id: number;
  label: string;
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

export function MatchDebugger({ initialTarget = null }: MatchDebuggerProps) {
  const [kind, setKind] = useState<"series" | "movie">("series");
  const [idInput, setIdInput] = useState("");
  const [seasonInput, setSeasonInput] = useState("");
  const [episodeInput, setEpisodeInput] = useState("");
  const [quickOptions, setQuickOptions] = useState<InventoryQuickOption[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<MatchExplainResult | null>(null);
  const autoRanKeyRef = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/inventory", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: InventoryAvailabilityResponse | null) => {
        if (!active || !data) return;
        const options: InventoryQuickOption[] = [
          ...(data.series ?? []).map((s) => ({
            value: `series:${s.tvdbId}`,
            kind: "series" as const,
            id: s.tvdbId,
            label: `Serie: ${s.title} (TVDB ${s.tvdbId})`,
          })),
          ...(data.movies ?? []).map((m) => ({
            value: `movie:${m.tmdbId}`,
            kind: "movie" as const,
            id: m.tmdbId,
            label: `Film: ${m.title}${m.year ? ` (${m.year})` : ""} (TMDB ${m.tmdbId})`,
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

  const handleSelectQuick = (value: string) => {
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

      const body: Record<string, unknown> =
        targetKind === "series"
          ? { kind: "series", tvdbId: numericId }
          : { kind: "movie", tmdbId: numericId };

      if (targetKind === "series") {
        if (rawSeason.trim() !== "") {
          const season = Number.parseInt(rawSeason.trim(), 10);
          if (!Number.isInteger(season) || season < 0) {
            setError("Staffel muss eine ganze Zahl ≥ 0 sein.");
            return;
          }
          body.season = season;
        }
        if (rawEpisode.trim() !== "") {
          const episode = Number.parseInt(rawEpisode.trim(), 10);
          if (!Number.isInteger(episode) || episode < 0) {
            setError("Episode muss eine ganze Zahl ≥ 0 sein.");
            return;
          }
          body.episode = episode;
        }
      }

      setRunning(true);
      setError(null);
      try {
        const response = await fetch("/api/diagnostics/match-explain", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        setResult(data as MatchExplainResult);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Match-Diagnose fehlgeschlagen.");
        setResult(null);
      } finally {
        setRunning(false);
      }
    },
    []
  );

  // One-shot auto-run when opened via deep-link from /shows (read-only dry-run).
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

  const runExplain = async (event: React.FormEvent) => {
    event.preventDefault();
    await executeExplain(kind, idInput, seasonInput, episodeInput);
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Interaktiver Match-Debugger (Dry-Run)</CardTitle>
          <CardDescription>
            Simuliert die komplette Matching-Pipeline rein lesend (0 DB-Writes, 0 Downloads — auch
            im Wartungsmodus) und erklärt für jeden Katalog-Kandidaten Treffer oder Ablehnungsgrund.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={(event) => void runExplain(event)} className="space-y-4">
            {quickOptions.length > 0 && (
              <div className="space-y-1">
                <label htmlFor="match-inventory-select" className="text-sm font-medium">
                  Aus überwachtem Bestand übernehmen (optional)
                </label>
                <select
                  id="match-inventory-select"
                  className="block w-full h-9 rounded-md border bg-background px-3 text-sm"
                  defaultValue=""
                  onChange={(event) => handleSelectQuick(event.target.value)}
                >
                  <option value="">– Titel aus Arr-Bestand wählen –</option>
                  {quickOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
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
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                ) : (
                  <Play className="w-4 h-4 mr-2" />
                )}
                Dry-Run starten
              </Button>
            </div>

            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </form>
        </CardContent>
      </Card>

      {result && (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-base">
                  {result.target.found
                    ? `${result.target.title}${result.target.year ? ` (${result.target.year})` : ""}`
                    : "Titel lokal nicht gefunden"}
                </CardTitle>
                <CardDescription>
                  Quelle: {result.target.source} · Katalog-Kandidaten: {result.catalogueCount} ·
                  Treffer: {result.matchedCount} · Abgelehnt: {result.rejectedCount}
                </CardDescription>
              </div>
              <div className="flex gap-2">
                <Badge variant="secondary">{result.matchedCount} Treffer</Badge>
                <Badge variant="outline">{result.rejectedCount} Abgelehnt</Badge>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {!result.target.found ? (
              <p className="text-sm text-muted-foreground">
                Für diese ID liegen keine lokalen Arr- oder Metadaten-Cache-Einträge vor.
                Synchronisiere Sonarr/Radarr in den Einstellungen oder wähle einen Titel aus dem
                Bestand.
              </p>
            ) : result.candidates.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Keine passenden Katalog-Kandidaten im lokalen Mediathek-Katalog gefunden.
              </p>
            ) : (
              result.candidates.map((candidate, idx) => {
                // Read-only link to pre-fill a new series ruleset draft when matching rejected a candidate.
                const draftHref =
                  result.query.kind === "series" &&
                  candidate.verdict === "rejected" &&
                  candidate.rejectionStage === "matching" &&
                  candidate.topic.trim() !== "" &&
                  result.target.title &&
                  result.target.title.trim() !== ""
                    ? buildRulesetDraftHref({
                        tvdbId: result.query.tvdbId,
                        topic: candidate.topic,
                        showName: result.target.title,
                        channel: candidate.channel,
                        sePreset: detectRulesetSePreset(candidate.title),
                      })
                    : null;

                return (
                  <div
                    key={`${candidate.channel}-${candidate.title}-${idx}`}
                    className="rounded-lg border p-3 space-y-2 text-sm"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        {candidate.verdict === "matched" ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                        ) : (
                          <XCircle className="w-4 h-4 text-destructive shrink-0" />
                        )}
                        <Badge variant="outline">{candidate.channel}</Badge>
                        <span className="font-medium truncate">{candidate.title}</span>
                      </div>
                      <Badge variant={candidate.verdict === "matched" ? "default" : "secondary"}>
                        {candidate.verdict === "matched" ? "Akzeptiert" : "Abgelehnt"}
                      </Badge>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs text-muted-foreground">
                      <div>
                        <strong>Enrichment:</strong>{" "}
                        {candidate.enrichment.cached
                          ? `${candidate.enrichment.sourceModule ?? "cache"} · Ton: ${candidate.enrichment.audioLanguage ?? "unbekannt"}${candidate.enrichment.resolution ? ` · ${candidate.enrichment.resolution}` : ""}`
                          : "nicht im Cache"}
                      </div>
                      <div>
                        <strong>Matching:</strong> {candidate.matching.detail}
                      </div>
                      <div>
                        <strong>Sprachpolitik:</strong> {candidate.languagePolicy.reason}
                      </div>
                    </div>
                    {candidate.releaseTitle && (
                      <p className="text-xs">
                        <strong>Release-Vorschau:</strong>{" "}
                        <code className="bg-muted px-1.5 py-0.5 rounded">
                          {candidate.releaseTitle}
                        </code>
                      </p>
                    )}
                    {(candidate.rejectionReason || draftHref) && (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        {candidate.rejectionReason ? (
                          <p className="text-xs text-destructive">
                            <strong>Ablehnung ({candidate.rejectionStage}):</strong>{" "}
                            {candidate.rejectionReason}
                          </p>
                        ) : (
                          <span />
                        )}
                        {draftHref && (
                          <Button
                            asChild
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-xs shrink-0"
                          >
                            <Link href={draftHref}>
                              <Settings2 className="w-3.5 h-3.5" />
                              Ruleset-Entwurf erstellen
                            </Link>
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
