"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Pause, Play, RefreshCw, RotateCcw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/shared/empty-state";
import { FilterPillGroup } from "@/components/shared/filter-pill-group";
import { TableSkeleton } from "@/components/shared/skeletons";
import { useToast } from "@/components/shared/toast-provider";
import { useLiveEvents } from "@/hooks/use-live-events";
import { apiFetch } from "@/lib/api-client";
import type { LiveActivityEvent } from "@/lib/live-events";
import {
  buildActivityExportCsv,
  buildActivityExportJson,
  downloadExportBlob,
} from "./activity-export";
import { ActivityLogTable } from "./activity-log-table";

type ActivityFilterKey = "all" | "search" | "download" | "sync" | "error";

const PAGE_SIZE = 50;

const FILTER_OPTIONS: ReadonlyArray<{ value: ActivityFilterKey; label: string }> = [
  { value: "all", label: "Alle" },
  { value: "search", label: "Suche/RSS" },
  { value: "download", label: "Downloads" },
  { value: "sync", label: "Sync" },
  { value: "error", label: "Fehler" },
];

function matchesClientFilter(
  event: LiveActivityEvent,
  filter: ActivityFilterKey,
  q: string
): boolean {
  const catOk =
    filter === "all" ||
    (filter === "error"
      ? event.category === "error" || event.outcome !== "ok"
      : event.category === filter);
  if (!catOk) return false;
  const term = q.trim().toLowerCase();
  if (!term) return true;
  const hay = [
    event.type,
    event.target,
    event.detail,
    event.errorCode,
    event.enrichmentStatus,
    ...(event.releaseSample ?? []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return hay.includes(term);
}

interface DiagnosticsApiPayload {
  events?: LiveActivityEvent[];
  total?: number;
  capacity?: number;
  source?: "database" | "memory";
}

/** Persistent, searchable, pausable and exportable activity audit log panel for `/logs`. */
export function ActivityLogPanel() {
  const { pushToast } = useToast();
  const [filter, setFilter] = useState<ActivityFilterKey>("all");
  const [searchInput, setSearchInput] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [paused, setPaused] = useState(false);
  const [queuedWhilePaused, setQueuedWhilePaused] = useState(0);

  const [events, setEvents] = useState<LiveActivityEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [capacity, setCapacity] = useState(3000);
  const [source, setSource] = useState<"database" | "memory">("database");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [visible, setVisible] = useState(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const loadEvents = useCallback(
    async (nextFilter: ActivityFilterKey, nextQ: string, nextOffset: number) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({ filter: nextFilter });
        if (nextQ.trim()) params.set("q", nextQ.trim());
        if (nextOffset > 0) params.set("offset", String(nextOffset));
        params.set("limit", String(PAGE_SIZE));
        const payload = await apiFetch<DiagnosticsApiPayload>(
          `/api/diagnostics?${params.toString()}`,
          { signal: controller.signal }
        );
        if (controller.signal.aborted) return;
        const rows = Array.isArray(payload?.events) ? payload.events : [];
        setEvents(rows);
        setTotal(typeof payload?.total === "number" ? payload.total : rows.length);
        if (typeof payload?.capacity === "number") setCapacity(payload.capacity);
        if (payload?.source === "database" || payload?.source === "memory") {
          setSource(payload.source);
        }
      } catch {
        if (controller.signal.aborted) return;
        setError("Diagnose-Ereignisse konnten nicht geladen werden.");
        setEvents([]);
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    void loadEvents(filter, appliedQuery, offset);
  }, [filter, appliedQuery, offset, loadEvents]);

  useEffect(() => {
    const onVisibility = () => {
      const next = document.visibilityState === "visible";
      setVisible(next);
      if (next && !paused) void loadEvents(filter, appliedQuery, offset);
    };
    setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [filter, appliedQuery, offset, paused, loadEvents]);

  const sseConnected = useLiveEvents({
    enabled: visible,
    onActivityRecorded: (incoming) => {
      if (!matchesClientFilter(incoming, filter, appliedQuery)) return;
      if (paused) {
        setQueuedWhilePaused((prev) => prev + 1);
        return;
      }
      if (offset > 0) return;
      setEvents((prev) => {
        if (prev.some((entry) => entry.id === incoming.id)) return prev;
        setTotal((t) => t + 1);
        return [incoming, ...prev].slice(0, PAGE_SIZE);
      });
    },
  });

  useEffect(() => {
    if (!visible || sseConnected || paused) return;
    const timer = setInterval(() => {
      void loadEvents(filter, appliedQuery, offset);
    }, 10_000);
    return () => clearInterval(timer);
  }, [visible, sseConnected, paused, filter, appliedQuery, offset, loadEvents]);

  const handleTogglePause = () => {
    if (paused) {
      setPaused(false);
      setQueuedWhilePaused(0);
      void loadEvents(filter, appliedQuery, offset);
    } else {
      setPaused(true);
    }
  };

  const handleResetFilters = () => {
    setFilter("all");
    setSearchInput("");
    setAppliedQuery("");
    setOffset(0);
  };

  const handleExport = (format: "json" | "csv") => {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    if (format === "json") {
      downloadExportBlob(
        buildActivityExportJson(events),
        "application/json",
        `pingufunk-audit-${stamp}.json`
      );
    } else {
      downloadExportBlob(
        buildActivityExportCsv(events),
        "text/csv;charset=utf-8",
        `pingufunk-audit-${stamp}.csv`
      );
    }
    pushToast({
      title: `Audit-Log als ${format.toUpperCase()} exportiert`,
      description: `${events.length} redaktierte Einträge heruntergeladen.`,
      variant: "info",
    });
  };

  const hasActiveFilters = filter !== "all" || appliedQuery !== "";

  return (
    <Card>
      <CardHeader className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle as="h2">Audit-Log &amp; Live-Ereignisse</CardTitle>
            <CardDescription>
              {source === "database"
                ? `Persistentes Audit-Log (bis ${capacity.toLocaleString("de-DE")} Einträge, automatisch redaktiert).`
                : `In-Memory-Ringpuffer (bis ${capacity} Einträge, automatisch redaktiert).`}{" "}
              API-Keys, Tokens und Zugangsdaten werden durch [REDACTED] ersetzt.
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={paused ? "default" : "outline"}
              aria-pressed={paused}
              onClick={handleTogglePause}
            >
              {paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
              {paused
                ? `Fortsetzen${queuedWhilePaused > 0 ? ` (+${queuedWhilePaused})` : ""}`
                : "Live pausieren"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={events.length === 0}
              onClick={() => handleExport("json")}
            >
              <Download className="w-3.5 h-3.5" />
              JSON
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={events.length === 0}
              onClick={() => handleExport("csv")}
            >
              <Download className="w-3.5 h-3.5" />
              CSV
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading}
              onClick={() => void loadEvents(filter, appliedQuery, offset)}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              Aktualisieren
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <FilterPillGroup
            ariaLabel="Ereignisfilter"
            value={filter}
            onChange={(next) => {
              setFilter(next);
              setOffset(0);
            }}
            options={FILTER_OPTIONS}
          />
          <form
            onSubmit={(event) => {
              event.preventDefault();
              setAppliedQuery(searchInput.trim());
              setOffset(0);
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <div className="relative w-64">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
              <Input
                aria-label="Ereignisse durchsuchen"
                placeholder="Typ, Ziel, Fehlercode oder Detail…"
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                className="h-8 pl-8 text-xs"
              />
            </div>
            <Button type="submit" size="xs" variant="secondary">
              Suchen
            </Button>
            {hasActiveFilters && (
              <Button type="button" size="xs" variant="ghost" onClick={handleResetFilters}>
                <RotateCcw className="w-3.5 h-3.5" />
                Zurücksetzen
              </Button>
            )}
          </form>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {error && (
          <p role="alert" className="text-sm text-status-error">
            {error}
          </p>
        )}
        {!error && loading && events.length === 0 ? (
          <TableSkeleton rows={6} columns={7} />
        ) : !error && events.length === 0 ? (
          <EmptyState
            title="Keine passenden Ereignisse vorhanden"
            description={
              hasActiveFilters
                ? "Passe Kategorie-Filter oder Suchbegriff an."
                : "Sobald Suchen, Syncs oder Downloads laufen, erscheinen sie hier live."
            }
          />
        ) : !error ? (
          <ActivityLogTable
            events={events}
            offset={offset}
            pageSize={PAGE_SIZE}
            total={total}
            loading={loading}
            onPrevPage={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
            onNextPage={() => setOffset((prev) => prev + PAGE_SIZE)}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}
