"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Download, Pause, Play, RefreshCw, Search } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { DecisionDiagnosis } from "@/components/decision-diagnosis";
import { readUiDiagnosis } from "@/lib/ui-diagnostics";
import type { DecisionReport } from "@/lib/decision-diagnostics";
import type { LiveActivityEvent } from "@/lib/live-events";
import { useLiveEvents } from "@/hooks/use-live-events";
import { apiFetch } from "@/lib/api-client";
import { MatchDebugger, type MatchDebuggerInitialTarget } from "./match-debugger";

type FilterKey = "all" | "search" | "download" | "sync" | "error";
type DiagnosticEvent = LiveActivityEvent;

const FILTERS: { key: FilterKey; label: string }[] = [
  { key: "all", label: "Alle" },
  { key: "search", label: "Suche/RSS" },
  { key: "download", label: "Downloads" },
  { key: "sync", label: "Sync" },
  { key: "error", label: "Fehler" },
];

const OUTCOME_BADGE: Record<
  DiagnosticEvent["outcome"],
  { label: string; variant: "default" | "secondary" | "destructive" | "outline" }
> = {
  ok: { label: "OK", variant: "secondary" },
  partial: { label: "Teilfehler", variant: "outline" },
  error: { label: "Fehler", variant: "destructive" },
};

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString("de-DE", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function parsePositiveInt(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value.trim())) return undefined;
  const num = Number.parseInt(value.trim(), 10);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

function parseNonNegativeInt(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value.trim())) return undefined;
  const num = Number.parseInt(value.trim(), 10);
  return Number.isSafeInteger(num) && num >= 0 ? num : undefined;
}

export default function LogsPage() {
  const [activeTab, setActiveTab] = useState<"live" | "match">("live");
  const [initialMatchTarget, setInitialMatchTarget] = useState<MatchDebuggerInitialTarget | null>(
    null
  );
  const [filter, setFilter] = useState<FilterKey>("all");
  const [searchTerm, setSearchTerm] = useState("");
  const [streamPaused, setStreamPaused] = useState(false);
  const [events, setEvents] = useState<DiagnosticEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<DecisionReport | null>(null);
  const [visible, setVisible] = useState(true);
  const eventsAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => eventsAbortRef.current?.abort(), []);

  // Read deep-link query params safely on the client (Next 16 static-build safe, zero hydration mismatch).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get("tab");
    const kind = params.get("kind");
    const tvdbId = parsePositiveInt(params.get("tvdbId"));
    const tmdbId = parsePositiveInt(params.get("tmdbId"));
    const season = parseNonNegativeInt(params.get("season"));
    const episode = parseNonNegativeInt(params.get("episode"));

    if (tab === "match" || kind === "series" || kind === "movie") {
      setActiveTab("match");
    }
    if (kind === "series" && tvdbId !== undefined) {
      setInitialMatchTarget({ kind: "series", id: tvdbId, season, episode });
    } else if (kind === "movie" && tmdbId !== undefined) {
      setInitialMatchTarget({ kind: "movie", id: tmdbId });
    }
  }, []);

  const loadEvents = useCallback(async (selectedFilter: FilterKey) => {
    eventsAbortRef.current?.abort();
    const controller = new AbortController();
    eventsAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const payload = await apiFetch<{ events?: DiagnosticEvent[] }>(
        `/api/diagnostics?filter=${selectedFilter}`,
        { signal: controller.signal }
      );
      if (controller.signal.aborted) return;
      setEvents(Array.isArray(payload?.events) ? payload.events : []);
    } catch {
      if (controller.signal.aborted) return;
      setError("Diagnose-Ringpuffer konnte nicht geladen werden.");
      setEvents([]);
    } finally {
      if (eventsAbortRef.current === controller) {
        eventsAbortRef.current = null;
      }
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadEvents(filter);
  }, [filter, loadEvents]);

  useEffect(() => {
    const onVisibility = () => {
      const next = document.visibilityState === "visible";
      setVisible(next);
      if (next && !streamPaused) void loadEvents(filter);
    };
    setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [filter, loadEvents, streamPaused]);

  const sseConnected = useLiveEvents({
    enabled: visible && !streamPaused,
    onActivityRecorded: (incoming) => {
      if (streamPaused) return;
      const matchesFilter =
        filter === "all" ||
        (filter === "error"
          ? incoming.category === "error" || incoming.outcome !== "ok"
          : incoming.category === filter);
      if (!matchesFilter) return;
      setEvents((prev) => {
        if (prev.some((entry) => entry.id === incoming.id)) return prev;
        return [incoming, ...prev].slice(0, 100);
      });
    },
  });

  useEffect(() => {
    if (!visible || sseConnected || streamPaused) return;
    const timer = setInterval(() => {
      void loadEvents(filter);
    }, 10_000);
    return () => clearInterval(timer);
  }, [visible, sseConnected, streamPaused, filter, loadEvents]);

  const visibleEvents = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return events;
    return events.filter((event) => {
      const haystack = [
        event.type,
        event.target,
        event.detail,
        event.errorCode,
        event.enrichmentStatus,
        ...(Array.isArray(event.releaseSample) ? event.releaseSample : []),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [events, searchTerm]);

  const handleExportJson = () => {
    if (visibleEvents.length === 0 || typeof window === "undefined") return;
    const payload = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        filter,
        ...(searchTerm.trim() ? { searchTerm: searchTerm.trim() } : {}),
        count: visibleEvents.length,
        events: visibleEvents,
      },
      null,
      2
    );
    const blob = new Blob([payload], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `pingufunk-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
    try {
      document.body.appendChild(link);
      link.click();
    } finally {
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    }
  };

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Diagnose &amp; Live-Aktivität</h1>
          <p className="text-muted-foreground text-sm">
            Redaktierter Ringpuffer der letzten 100 Newznab-, SAB- und Worker-Ereignisse
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={streamPaused ? "secondary" : "outline"} className="text-xs font-normal">
            {streamPaused ? "Stream pausiert" : sseConnected ? "Live (SSE)" : "Polling"}
          </Badge>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-pressed={streamPaused}
            onClick={() => {
              const next = !streamPaused;
              setStreamPaused(next);
              if (!next) void loadEvents(filter);
            }}
          >
            {streamPaused ? (
              <>
                <Play className="w-4 h-4 mr-1.5" />
                Stream fortsetzen
              </>
            ) : (
              <>
                <Pause className="w-4 h-4 mr-1.5" />
                Stream pausieren
              </>
            )}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleExportJson}
            disabled={visibleEvents.length === 0}
          >
            <Download className="w-4 h-4 mr-1.5" />
            JSON exportieren
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void loadEvents(filter)}
            disabled={loading}
          >
            <RefreshCw className={`w-4 h-4 mr-2 ${loading ? "animate-spin" : ""}`} />
            Aktualisieren
          </Button>
        </div>
      </div>

      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(value === "match" ? "match" : "live")}
        className="space-y-4"
      >
        <TabsList>
          <TabsTrigger value="live">Live-Aktivität</TabsTrigger>
          <TabsTrigger value="match">Match-Diagnose</TabsTrigger>
        </TabsList>

        <TabsContent value="live" className="space-y-6">
          <Card>
            <CardHeader className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <CardTitle>Live-Ereignisse</CardTitle>
                  <CardDescription>
                    API-Keys, Tokens und Zugangsdaten werden automatisch durch [REDACTED] ersetzt.
                  </CardDescription>
                </div>
                <fieldset className="border-0 p-0 m-0 min-w-0">
                  <legend className="sr-only">Ereignisfilter</legend>
                  <div className="flex flex-wrap gap-2">
                    {FILTERS.map((entry) => (
                      <Button
                        key={entry.key}
                        type="button"
                        size="sm"
                        variant={filter === entry.key ? "default" : "outline"}
                        aria-pressed={filter === entry.key}
                        onClick={() => setFilter(entry.key)}
                      >
                        {entry.label}
                      </Button>
                    ))}
                  </div>
                </fieldset>
              </div>
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <Input
                  aria-label="Ereignisse durchsuchen"
                  placeholder="Typ, Ziel, Fehlercode oder Release-Titel filtern..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="pl-9 h-9"
                />
              </div>
            </CardHeader>
            <CardContent>
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              {!error && !loading && visibleEvents.length === 0 && (
                <p className="text-sm text-muted-foreground py-6 text-center">
                  {searchTerm.trim()
                    ? "Keine Ereignisse für diesen Suchbegriff im aktuellen Filter."
                    : "Keine passenden Ereignisse im Ringpuffer vorhanden."}
                </p>
              )}
              {!error && visibleEvents.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b text-left text-xs text-muted-foreground">
                        <th className="py-2 pr-3 font-medium">Zeit</th>
                        <th className="py-2 pr-3 font-medium">Typ</th>
                        <th className="py-2 pr-3 font-medium">Ziel</th>
                        <th className="py-2 pr-3 font-medium">Dauer</th>
                        <th className="py-2 pr-3 font-medium">Treffer</th>
                        <th className="py-2 pr-3 font-medium">Status</th>
                        <th className="py-2 font-medium">Hinweis</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {visibleEvents.map((event) => {
                        const badge = OUTCOME_BADGE[event.outcome];
                        const statusNote = [event.enrichmentStatus, event.errorCode]
                          .filter(Boolean)
                          .join(" · ");
                        const releaseSample = Array.isArray(event.releaseSample)
                          ? event.releaseSample.slice(0, 3)
                          : [];
                        const hasNote =
                          Boolean(statusNote) || Boolean(event.detail) || releaseSample.length > 0;
                        return (
                          <tr key={event.id} className="align-top">
                            <td className="py-2 pr-3 whitespace-nowrap font-mono text-xs text-muted-foreground">
                              {formatTime(event.timestamp)}
                            </td>
                            <td className="py-2 pr-3 whitespace-nowrap font-medium">
                              {event.type}
                            </td>
                            <td className="py-2 pr-3 max-w-[14rem] truncate" title={event.target}>
                              {event.target}
                            </td>
                            <td className="py-2 pr-3 whitespace-nowrap font-mono text-xs">
                              {event.durationMs !== undefined ? `${event.durationMs} ms` : "–"}
                            </td>
                            <td className="py-2 pr-3 whitespace-nowrap font-mono text-xs">
                              {event.resultCount !== undefined ? event.resultCount : "–"}
                            </td>
                            <td className="py-2 pr-3 whitespace-nowrap">
                              <Badge variant={badge.variant}>{badge.label}</Badge>
                            </td>
                            <td className="py-2 min-w-[16rem] max-w-md text-xs text-muted-foreground">
                              {!hasNote ? (
                                "–"
                              ) : (
                                <div className="max-w-md min-w-0 space-y-1">
                                  {statusNote && (
                                    <p
                                      className={
                                        event.detail || releaseSample.length > 0
                                          ? "break-words font-medium text-foreground/85"
                                          : "break-words"
                                      }
                                    >
                                      {statusNote}
                                    </p>
                                  )}
                                  {event.detail && (
                                    <p className="break-words leading-snug text-muted-foreground">
                                      {event.detail}
                                    </p>
                                  )}
                                  {releaseSample.length > 0 && (
                                    <div className="flex flex-wrap gap-1 pt-0.5">
                                      {releaseSample.map((title, index) => (
                                        <Badge
                                          key={`${event.id}-rel-${index}`}
                                          variant="outline"
                                          className="max-w-full min-w-0 font-mono text-[11px] font-normal text-foreground/85"
                                          title={title}
                                        >
                                          <span className="truncate">{title}</span>
                                        </Badge>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Letzte Suchdiagnose dieses Browser-Tabs</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Gespeichert höchstens fünf Minuten verfügbar; die Anzeige ist eine Momentaufnahme
                bis zum erneuten Lesen. Keine Suchtexte, Medien-URLs, Bibliotheksdaten, Tokens oder
                freien Exceptiontexte gespeichert. Ein neuer Suchversuch ersetzt den vorherigen
                Bericht.
              </p>
              <Button variant="outline" onClick={() => setReport(readUiDiagnosis())}>
                Gespeicherten Bericht lesen
              </Button>
              <DecisionDiagnosis report={report} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Die Zustände getrennt prüfen</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <p>
                <Link href="/search" className="underline">
                  Suche
                </Link>{" "}
                /{" "}
                <Link href="/search?type=movies" className="underline">
                  Filme
                </Link>
                : Katalog, Fassung und Beleggrenzen der jeweiligen Anfrage.
              </p>
              <p>
                <Link href="/downloads" className="underline">
                  Downloads
                </Link>
                : Auftrag, lokaler Dateizustand und optional zugeordneter Arr-Import. Completed
                allein bestätigt keinen Import.
              </p>
              <p>
                <Link href="/settings" className="underline">
                  Einstellungen
                </Link>
                : aktuelle Runtime-/Tool-/Backendbereitschaft.
              </p>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="match">
          <MatchDebugger initialTarget={initialMatchTarget} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
