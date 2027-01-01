"use client";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RefreshCw } from "lucide-react";
import type { DownloadPageMeta } from "@/downloads/download-page";
import { useSettings } from "@/contexts/settings-context";
import { QueueStatusHeader, QueueTable } from "./queue-controls";
import { HistorySection } from "./history-controls";
import { DOWNLOADS_PAGE_SIZE, useDownloads } from "./use-downloads";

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
        {DOWNLOADS_PAGE_SIZE} pro Seite
      </p>
      <div className="flex gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={meta.start === 0}
          onClick={() => change(Math.max(0, meta.start - DOWNLOADS_PAGE_SIZE))}
        >
          Zurück
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={meta.start + DOWNLOADS_PAGE_SIZE >= meta.noofslots}
          onClick={() => change(meta.start + DOWNLOADS_PAGE_SIZE)}
        >
          Weiter
        </Button>
      </div>
    </div>
  );
}

export default function DownloadsPage() {
  const { updateSetting } = useSettings();
  const {
    queue,
    history,
    historyCounts,
    categories,
    queueSummary,
    writesEnabled,
    isLoading,
    lastRefresh,
    readError,
    actionError,
    actionNotice,
    pendingIds,
    busyGlobal,
    queueMeta,
    historyMeta,
    draft,
    setDraft,
    applyFilter,
    resetFilter,
    setQueueStart,
    setHistoryStart,
    requestKey,
    loadedKey,
    sseConnected,
    fetchData,
    runAction,
    runSpeedLimitChange,
  } = useDownloads();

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
        onChangeSpeedLimit={(kbps) =>
          void runSpeedLimitChange(kbps, (value) => updateSetting("download.speedLimitKbps", value))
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
          applyFilter();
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
        <div className="flex flex-col gap-1">
          <label htmlFor="download-status" className="text-sm font-medium">
            History-Status
          </label>
          <select
            id="download-status"
            className="h-9 min-w-36 rounded-md border border-input bg-background px-3 py-1 text-sm"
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
        <Button type="button" variant="ghost" onClick={resetFilter}>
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
                  busyGlobal={busyGlobal}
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
                  onBulkPause={(ids) =>
                    void runAction(
                      { action: "pause", ids },
                      undefined,
                      "Auswahl konnte nicht pausiert werden.",
                      () => `${ids.length} Auftrag/Aufträge pausiert.`
                    )
                  }
                  onBulkResume={(ids) =>
                    void runAction(
                      { action: "resume", ids },
                      undefined,
                      "Auswahl konnte nicht fortgesetzt werden.",
                      () => `${ids.length} Auftrag/Aufträge fortgesetzt.`
                    )
                  }
                  onBulkPriority={(ids, priority) =>
                    void runAction(
                      { action: "priority", ids, priority },
                      undefined,
                      "Priorität für Auswahl konnte nicht geändert werden.",
                      () => `Priorität für ${ids.length} Auftrag/Aufträge aktualisiert.`
                    )
                  }
                  onBulkCategory={(ids, category) =>
                    void runAction(
                      { action: "change_cat", ids, category },
                      undefined,
                      "Kategorie für Auswahl konnte nicht geändert werden.",
                      () =>
                        `Kategorie für ${ids.length} Auftrag/Aufträge auf „${category}“ gesetzt.`
                    )
                  }
                  onBulkDelete={(ids, delFiles) =>
                    void runAction(
                      { action: "delete", target: "queue", ids, delFiles },
                      undefined,
                      "Ausgewählte Downloads konnten nicht entfernt werden.",
                      (data) => {
                        const deleted =
                          typeof data.deleted === "number" ? data.deleted : ids.length;
                        return `${deleted} Auftrag/Aufträge aus der Queue entfernt.`;
                      }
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
                onDeleteItem={(id, delFiles) =>
                  void runAction(
                    { action: "delete", target: "history", ids: [id], delFiles },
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
                onClearFailed={(delFiles) =>
                  void runAction(
                    { action: "delete", target: "history", ids: "failed", delFiles },
                    undefined,
                    "Fehlgeschlagene Downloads konnten nicht geleert werden.",
                    (data) => {
                      const deleted = typeof data.deleted === "number" ? data.deleted : 0;
                      const skipped = typeof data.skipped === "number" ? data.skipped : 0;
                      return skipped > 0
                        ? `${deleted} fehlgeschlagene Einträge geleert (${skipped} geschützte Einträge übersprungen).`
                        : `${deleted} fehlgeschlagene Einträge geleert.`;
                    }
                  )
                }
                onClearAll={(delFiles) =>
                  void runAction(
                    { action: "delete", target: "history", ids: "all", delFiles },
                    undefined,
                    "Download-History konnte nicht geleert werden.",
                    (data) => {
                      const deleted = typeof data.deleted === "number" ? data.deleted : 0;
                      const skipped = typeof data.skipped === "number" ? data.skipped : 0;
                      return skipped > 0
                        ? `${deleted} History-Einträge geleert (${skipped} geschützte Einträge übersprungen).`
                        : `${deleted} History-Einträge geleert.`;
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
