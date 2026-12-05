"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { RefreshCw, X, RotateCcw } from "lucide-react";
import { formatSize } from "@/lib/formatters";
import { getStatusBadge } from "@/components/shared/status-badge";
import { Input } from "@/components/ui/input";
import { downloadPollDelay } from "@/lib/download-read";
import { parseQueuePage, parseHistoryPage, type DownloadPageMeta } from "@/downloads/download-page";
import { JobDiagnosis } from "@/components/job-diagnosis";
import { useLiveEvents } from "@/hooks/use-live-events";
import {
  QueueStatusHeader,
  QueueTable,
  type UiQueueSlot,
  type UiQueueSummary,
} from "./queue-controls";

const pageSize = 50;
const emptyMeta: DownloadPageMeta = { noofslots: 0, noofslots_total: 0, start: 0, limit: pageSize };
const defaultSummary: UiQueueSummary = {
  status: "Idle",
  paused: false,
  speed: "0 B/s",
  mb: "0.00",
  mbleft: "0.00",
  diskspace1: "0.00",
  diskspacetotal1: "0.00",
};

function PageControls({
  meta,
  rows,
  change,
}: {
  meta: DownloadPageMeta;
  rows: number;
  change: (start: number) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 mt-4">
      <p className="text-sm text-muted-foreground" aria-live="polite">
        {rows ? `${meta.start + 1}–${meta.start + rows}` : "0"} von {meta.noofslots} · höchstens{" "}
        {pageSize} pro Seite
      </p>
      <div className="flex gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={meta.start === 0}
          onClick={() => change(Math.max(0, meta.start - pageSize))}
        >
          Zurück
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={meta.start + pageSize >= meta.noofslots}
          onClick={() => change(meta.start + pageSize)}
        >
          Weiter
        </Button>
      </div>
    </div>
  );
}

interface HistorySlot {
  nzo_id: string;
  name: string;
  status: string;
  completed: number;
  category: string;
  storage: string;
  bytes: number;
  fail_message: string;
}

export default function DownloadsPage() {
  const [queue, setQueue] = useState<UiQueueSlot[]>([]);
  const [history, setHistory] = useState<HistorySlot[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [queueSummary, setQueueSummary] = useState<UiQueueSummary>(defaultSummary);
  const [writesEnabled, setWritesEnabled] = useState(true);
  const [isLoading, setIsLoading] = useState(true);
  const [lastRefresh, setLastRefresh] = useState<Date>(() => new Date());
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set());
  const [busyGlobal, setBusyGlobal] = useState(false);
  const [queueStart, setQueueStart] = useState(0);
  const [historyStart, setHistoryStart] = useState(0);
  const [queueMeta, setQueueMeta] = useState(emptyMeta);
  const [historyMeta, setHistoryMeta] = useState(emptyMeta);
  const [filter, setFilter] = useState({ search: "", category: "", status: "" });
  const [draft, setDraft] = useState(filter);
  const [visible, setVisible] = useState(true);
  const generation = useRef(0);
  const pendingRead = useRef<AbortController | null>(null);
  const requestKey = `${queueStart}/${historyStart}/${JSON.stringify(filter)}`;
  const dataKey = useRef("");
  const [loadedKey, setLoadedKey] = useState("");
  const cancelRead = useCallback(() => {
    generation.current++;
    pendingRead.current?.abort();
  }, []);

  const fetchData = useCallback(async () => {
    const current = ++generation.current;
    pendingRead.current?.abort();
    const controller = new AbortController();
    pendingRead.current = controller;
    setIsLoading(true);
    if (dataKey.current !== requestKey) {
      // Keep stale data only for the same page/filter. Never label the previous
      // page as the new window after a failed navigation request.
      setQueue([]);
      setHistory([]);
      setQueueMeta({ ...emptyMeta, start: queueStart });
      setHistoryMeta({ ...emptyMeta, start: historyStart });
    }
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      const params = new URLSearchParams({
        queueStart: String(queueStart),
        queueLimit: String(pageSize),
        historyStart: String(historyStart),
        historyLimit: String(pageSize),
      });
      if (filter.search) params.set("search", filter.search);
      if (filter.category) params.set("category", filter.category);
      if (filter.status) params.set("status", filter.status);

      const response = await fetch(`/api/downloads?${params}`, { signal, cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      const nextQueue = parseQueuePage(data.queue, queueStart, pageSize);
      const nextHistory = parseHistoryPage(data.history, historyStart, pageSize);
      if (current !== generation.current) return;
      setQueue(nextQueue.slots);
      setQueueMeta(nextQueue.meta);
      setHistory(nextHistory.slots);
      setHistoryMeta(nextHistory.meta);
      setCategories(Array.isArray(data.categories) ? data.categories : []);
      setWritesEnabled(data.writesEnabled !== false);
      setQueueSummary({
        status: data.queue?.status ?? "Idle",
        paused: Boolean(data.queue?.paused),
        speed: String(data.queue?.speed ?? "0 B/s"),
        mb: String(data.queue?.mb ?? "0.00"),
        mbleft: String(data.queue?.mbleft ?? "0.00"),
        diskspace1: String(data.queue?.diskspace1 ?? "0.00"),
        diskspacetotal1: String(data.queue?.diskspacetotal1 ?? "0.00"),
      });
      dataKey.current = requestKey;
      setLoadedKey(requestKey);
      setReadError(null);
      setLastRefresh(new Date());
    } catch {
      if (current === generation.current && !controller.signal.aborted)
        setReadError(
          "Downloads konnten nicht aktualisiert werden. Ein angezeigter Bestand kann veraltet sein."
        );
    } finally {
      if (current === generation.current) {
        pendingRead.current = null;
        setIsLoading(false);
      }
    }
  }, [queueStart, historyStart, filter, requestKey]);

  useEffect(() => {
    void fetchData();
    return cancelRead;
  }, [fetchData, cancelRead]);

  useEffect(() => {
    const update = () => {
      const next = document.visibilityState === "visible";
      setVisible(next);
      if (next) void fetchData();
    };
    setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, [fetchData]);

  const sseConnected = useLiveEvents({
    enabled: visible,
    onQueueUpdated: () => {
      void fetchData();
    },
  });

  useEffect(() => {
    // When SSE is active and reads are healthy, fall back to a light 30s safety refresh only.
    const delay =
      sseConnected && !readError
        ? visible
          ? 30_000
          : null
        : downloadPollDelay(visible, queueMeta.noofslots_total, readError !== null);
    if (delay === null || isLoading) return;
    const timer = setTimeout(() => {
      void fetchData();
    }, delay);
    return () => clearTimeout(timer);
  }, [
    visible,
    sseConnected,
    queueMeta.noofslots_total,
    readError,
    isLoading,
    lastRefresh,
    fetchData,
  ]);

  const runAction = useCallback(
    async (body: Record<string, unknown>, lockId?: string, errorMessage?: string) => {
      setActionError(null);
      if (lockId) {
        setPendingIds((prev) => new Set(prev).add(lockId));
      } else {
        setBusyGlobal(true);
      }
      try {
        const res = await fetch("/api/downloads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = (await res.json().catch(() => ({}))) as { status?: boolean; error?: string };
        if (!res.ok || !data.status) {
          throw new Error(data.error || errorMessage || `HTTP ${res.status}`);
        }
        await fetchData();
      } catch (error) {
        const message =
          error instanceof Error && error.message
            ? error.message
            : errorMessage || "Aktion wurde nicht bestätigt. Bestand prüfen.";
        setActionError(message);
      } finally {
        if (lockId) {
          setPendingIds((prev) => {
            const next = new Set(prev);
            next.delete(lockId);
            return next;
          });
        } else {
          setBusyGlobal(false);
        }
      }
    },
    [fetchData]
  );

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Downloads</h1>
          <p className="text-muted-foreground text-sm">Verwalte Queue, Prioritäten und History</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground" suppressHydrationWarning>
            Aktualisiert: {lastRefresh.toLocaleTimeString("de-DE")}
          </span>
          <Button variant="outline" size="sm" onClick={() => void fetchData()} disabled={isLoading}>
            <RefreshCw className="w-4 h-4 mr-1" />
            {isLoading ? "Aktualisiere…" : "Aktualisieren"}
          </Button>
        </div>
      </div>

      <QueueStatusHeader
        summary={queueSummary}
        writesEnabled={writesEnabled}
        busyGlobal={busyGlobal}
        sseConnected={sseConnected}
        onToggleGlobalPause={(pause) =>
          void runAction(
            { action: pause ? "pause" : "resume", ids: "all" },
            undefined,
            pause ? "Queue konnte nicht pausiert werden." : "Queue konnte nicht fortgesetzt werden."
          )
        }
      />

      {(readError || actionError) && (
        <p role="alert" className="text-sm text-destructive">
          {actionError || readError}
        </p>
      )}

      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          setQueueStart(0);
          setHistoryStart(0);
          setFilter(draft);
        }}
      >
        <div className="space-y-1">
          <label htmlFor="download-search" className="text-sm font-medium">
            Name enthält
          </label>
          <Input
            id="download-search"
            maxLength={200}
            value={draft.search}
            onChange={(event) => setDraft({ ...draft, search: event.target.value })}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="download-category" className="text-sm font-medium">
            Kategorie
          </label>
          <Input
            id="download-category"
            placeholder="Alle (z. B. sonarr)"
            maxLength={96}
            value={draft.category}
            onChange={(event) => setDraft({ ...draft, category: event.target.value })}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="download-status" className="text-sm font-medium">
            History-Status
          </label>
          <select
            id="download-status"
            className="block h-9 rounded-md border bg-background px-3 text-sm"
            value={draft.status}
            onChange={(event) => setDraft({ ...draft, status: event.target.value })}
          >
            <option value="">Alle</option>
            <option value="Completed">Abgeschlossen</option>
            <option value="Failed">Fehlgeschlagen</option>
          </select>
        </div>
        <Button type="submit" variant="outline">
          Filtern
        </Button>
        <Button
          type="button"
          variant="ghost"
          onClick={() => {
            const cleared = { search: "", category: "", status: "" };
            setDraft(cleared);
            setFilter(cleared);
            setQueueStart(0);
            setHistoryStart(0);
          }}
        >
          Zurücksetzen
        </Button>
      </form>
      <p className="text-xs text-muted-foreground">
        Live-Updates über Server-Sent Events (mit automatischem Polling-Fallback bei
        Verbindungsabbruch). Ausgeblendet kein Polling. Ein Downloadabschluss ist kein bestätigter
        Sonarr-/Radarr-Import.
      </p>

      <Card>
        <CardHeader>
          <CardTitle>Download-Verwaltung</CardTitle>
        </CardHeader>
        <CardContent>
          <Tabs defaultValue="queue">
            <TabsList className="mb-4">
              <TabsTrigger value="queue">Queue ({queueMeta.noofslots})</TabsTrigger>
              <TabsTrigger value="history">History ({historyMeta.noofslots})</TabsTrigger>
            </TabsList>

            <TabsContent value="queue">
              <PageControls meta={queueMeta} rows={queue.length} change={setQueueStart} />
              {isLoading && loadedKey !== requestKey ? (
                <p className="text-muted-foreground text-center py-8">Laden...</p>
              ) : !readError && queue.length === 0 ? (
                <p className="text-muted-foreground text-center py-8">Keine aktiven Downloads</p>
              ) : (
                <QueueTable
                  queue={queue}
                  categories={categories}
                  writesEnabled={writesEnabled}
                  pendingIds={pendingIds}
                  onPauseItem={(id) =>
                    void runAction({ action: "pause", ids: [id] }, id, "Pausieren fehlgeschlagen.")
                  }
                  onResumeItem={(id) =>
                    void runAction(
                      { action: "resume", ids: [id] },
                      id,
                      "Fortsetzen fehlgeschlagen."
                    )
                  }
                  onChangePriority={(id, priority) =>
                    void runAction(
                      { action: "priority", ids: [id], priority },
                      id,
                      "Priorität konnte nicht geändert werden."
                    )
                  }
                  onChangeCategory={(id, category) =>
                    void runAction(
                      { action: "change_cat", ids: [id], category },
                      id,
                      "Kategorie konnte nicht geändert werden."
                    )
                  }
                  onDeleteItem={(id, delFiles) =>
                    void runAction(
                      { action: "delete", target: "queue", ids: [id], delFiles },
                      id,
                      "Download konnte nicht entfernt werden."
                    )
                  }
                />
              )}
            </TabsContent>

            <TabsContent value="history">
              <PageControls meta={historyMeta} rows={history.length} change={setHistoryStart} />
              {isLoading && loadedKey !== requestKey ? (
                <p className="text-muted-foreground text-center py-8">Laden...</p>
              ) : !readError && history.length === 0 ? (
                <p className="text-muted-foreground text-center py-8">
                  Keine Downloads in der History
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Name</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Abgeschlossen</TableHead>
                        <TableHead>Größe</TableHead>
                        <TableHead className="w-24">Aktionen</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {history.map((item) => (
                        <TableRow key={item.nzo_id}>
                          <TableCell className="font-medium max-w-xs">
                            <span className="truncate block">{item.name}</span>
                            {item.fail_message && (
                              <span className="text-xs text-destructive">
                                Fehler gemeldet – geschlossene Diagnose lesen.
                              </span>
                            )}
                            <JobDiagnosis id={item.nzo_id} />
                          </TableCell>
                          <TableCell>{getStatusBadge(item.status)}</TableCell>
                          <TableCell>
                            {new Date(item.completed * 1000).toLocaleDateString("de-DE", {
                              day: "2-digit",
                              month: "2-digit",
                              year: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </TableCell>
                          <TableCell>{formatSize(item.bytes)}</TableCell>
                          <TableCell>
                            <div className="flex gap-1">
                              {item.status.toLowerCase() === "failed" && (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  onClick={() =>
                                    void runAction(
                                      { action: "retry", id: item.nzo_id },
                                      item.nzo_id,
                                      "Erneuter Download wurde nicht bestätigt."
                                    )
                                  }
                                  title="Erneut versuchen"
                                  disabled={!writesEnabled || pendingIds.has(item.nzo_id)}
                                >
                                  <RotateCcw className="w-4 h-4" />
                                </Button>
                              )}
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() =>
                                  void runAction(
                                    {
                                      action: "delete",
                                      target: "history",
                                      ids: [item.nzo_id],
                                      delFiles: true,
                                    },
                                    item.nzo_id,
                                    "Löschen wurde nicht bestätigt."
                                  )
                                }
                                title="Löschen"
                                disabled={!writesEnabled || pendingIds.has(item.nzo_id)}
                              >
                                <X className="w-4 h-4" />
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
    </div>
  );
}
