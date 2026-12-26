"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { RefreshCw } from "lucide-react";
import { Input } from "@/components/ui/input";
import { downloadPollDelay } from "@/lib/download-read";
import { apiFetch } from "@/lib/api-client";
import { parseQueuePage, parseHistoryPage, type DownloadPageMeta } from "@/downloads/download-page";
import { useLiveEvents } from "@/hooks/use-live-events";
import {
  QueueStatusHeader,
  QueueTable,
  type UiQueueSlot,
  type UiQueueSummary,
} from "./queue-controls";
import { HistorySection, type HistorySlot } from "./history-controls";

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

export default function DownloadsPage() {
  const [queue, setQueue] = useState<UiQueueSlot[]>([]);
  const [history, setHistory] = useState<HistorySlot[]>([]);
  const [historyCounts, setHistoryCounts] = useState({ completed: 0, failed: 0 });
  const [categories, setCategories] = useState<string[]>([]);
  const [queueSummary, setQueueSummary] = useState<UiQueueSummary>(defaultSummary);
  const [writesEnabled, setWritesEnabled] = useState(true);
  const [isLoading, setIsLoading] = useState(true);
  const [lastRefresh, setLastRefresh] = useState<Date>(() => new Date());
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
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
      const params = new URLSearchParams({
        queueStart: String(queueStart),
        queueLimit: String(pageSize),
        historyStart: String(historyStart),
        historyLimit: String(pageSize),
      });
      if (filter.search) params.set("search", filter.search);
      if (filter.category) params.set("category", filter.category);
      if (filter.status) params.set("status", filter.status);

      const data = await apiFetch<{
        queue?: {
          status?: "Downloading" | "Idle" | "Paused";
          paused?: boolean;
          speed?: string;
          mb?: string;
          mbleft?: string;
          diskspace1?: string;
          diskspacetotal1?: string;
        };
        history?: unknown;
        historyCounts?: { completed?: number; failed?: number };
        categories?: string[];
        writesEnabled?: boolean;
      }>(`/api/downloads?${params}`, { signal: controller.signal, timeoutMs: 15_000 });
      const nextQueue = parseQueuePage(data?.queue, queueStart, pageSize);
      const nextHistory = parseHistoryPage(data?.history, historyStart, pageSize);
      if (current !== generation.current) return;
      setQueue(nextQueue.slots);
      setQueueMeta(nextQueue.meta);
      setHistory(nextHistory.slots);
      setHistoryMeta(nextHistory.meta);
      setHistoryCounts({
        completed:
          typeof data.historyCounts?.completed === "number"
            ? data.historyCounts.completed
            : nextHistory.slots.filter((slot) => slot.status.toLowerCase() === "completed").length,
        failed:
          typeof data.historyCounts?.failed === "number"
            ? data.historyCounts.failed
            : nextHistory.slots.filter((slot) => slot.status.toLowerCase() === "failed").length,
      });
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
    async (
      body: Record<string, unknown>,
      lockId?: string,
      errorMessage?: string,
      onSuccess?: (data: Record<string, unknown>) => string | null
    ) => {
      setActionError(null);
      setActionNotice(null);
      if (lockId) {
        setPendingIds((prev) => new Set(prev).add(lockId));
      } else {
        setBusyGlobal(true);
      }
      try {
        const data = await apiFetch<Record<string, unknown>>("/api/downloads", {
          method: "POST",
          body,
        });
        if (!data?.status) {
          const errMsg = typeof data?.error === "string" ? data.error : undefined;
          throw new Error(errMsg || errorMessage || "Aktion fehlgeschlagen");
        }
        const notice = onSuccess ? onSuccess(data) : null;
        if (notice) setActionNotice(notice);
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
      {!actionError && actionNotice && (
        <output className="block text-sm text-muted-foreground">{actionNotice}</output>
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
              <HistorySection
                history={history}
                completedCount={historyCounts.completed}
                failedCount={historyCounts.failed}
                writesEnabled={writesEnabled}
                busyGlobal={busyGlobal}
                pendingIds={pendingIds}
                isLoading={isLoading}
                isFresh={loadedKey === requestKey}
                hasReadError={readError !== null}
                onRetryItem={(id) =>
                  void runAction(
                    { action: "retry", id },
                    id,
                    "Erneuter Download wurde nicht bestätigt."
                  )
                }
                onDeleteItem={(id) =>
                  void runAction(
                    { action: "delete", target: "history", ids: [id], delFiles: true },
                    id,
                    "Löschen wurde nicht bestätigt."
                  )
                }
                onRetryFailed={() =>
                  void runAction(
                    { action: "retry_failed" },
                    undefined,
                    "Fehlgeschlagene Downloads konnten nicht neu eingereiht werden.",
                    (data) => {
                      const retried = typeof data.retried === "number" ? data.retried : 0;
                      const skipped = typeof data.skipped === "number" ? data.skipped : 0;
                      return skipped > 0
                        ? `${retried} fehlgeschlagene Downloads neu eingereiht (${skipped} übersprungen).`
                        : `${retried} fehlgeschlagene Downloads neu eingereiht.`;
                    }
                  )
                }
                onClearCompleted={(delFiles) =>
                  void runAction(
                    { action: "delete", target: "history", ids: "completed", delFiles },
                    undefined,
                    "Abgeschlossene Downloads konnten nicht geleert werden.",
                    (data) => {
                      const deleted = typeof data.deleted === "number" ? data.deleted : 0;
                      const skipped = typeof data.skipped === "number" ? data.skipped : 0;
                      return skipped > 0
                        ? `${deleted} abgeschlossene Einträge geleert (${skipped} geschützte Einträge übersprungen).`
                        : `${deleted} abgeschlossene Einträge geleert.`;
                    }
                  )
                }
              />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
    </div>
  );
}
