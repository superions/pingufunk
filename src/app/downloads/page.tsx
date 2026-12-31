"use client";

import { useEffect, useState } from "react";
import { Download, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { TableSkeleton } from "@/components/shared/skeletons";
import { useLocale } from "@/contexts/locale-context";
import type { DownloadPageMeta } from "@/downloads/download-page";
import { QueueBulkActionBar } from "./bulk-action-bar";
import { DownloadsFilterBar } from "./filter-bar";
import { HistorySection } from "./history-controls";
import { LaneStatusStrip } from "./lane-status-strip";
import { QueueTable } from "./queue-controls";
import { QueueStatusHeader } from "./queue-status-header";
import { DOWNLOADS_PAGE_SIZE, useDownloads, type DownloadsTab } from "./use-downloads";

function PageControls({
  meta,
  rows,
  change,
}: {
  meta: DownloadPageMeta;
  rows: number;
  change: (start: number) => void;
}) {
  const { t, formatNumber } = useLocale();
  const range = rows ? `${meta.start + 1}–${meta.start + rows}` : "0";
  return (
    <div className="flex items-center justify-between gap-3 mb-3">
      <p className="text-xs text-muted-foreground tabular-nums" aria-live="polite">
        {t("downloads.pageRange", {
          range,
          total: formatNumber(meta.noofslots),
          pageSize: DOWNLOADS_PAGE_SIZE,
        })}
      </p>
      <div className="flex gap-2">
        <Button
          variant="outline"
          size="xs"
          disabled={meta.start === 0}
          onClick={() => change(Math.max(0, meta.start - DOWNLOADS_PAGE_SIZE))}
        >
          {t("common.back")}
        </Button>
        <Button
          variant="outline"
          size="xs"
          disabled={meta.start + DOWNLOADS_PAGE_SIZE >= meta.noofslots}
          onClick={() => change(meta.start + DOWNLOADS_PAGE_SIZE)}
        >
          {t("common.next")}
        </Button>
      </div>
    </div>
  );
}

function toggleSetEntry(prev: Set<string>, id: string): Set<string> {
  const next = new Set(prev);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

export default function DownloadsPage() {
  const { t, formatTime } = useLocale();
  const d = useDownloads();
  const [selectedQueueIds, setSelectedQueueIds] = useState<Set<string>>(() => new Set());
  const [selectedHistoryIds, setSelectedHistoryIds] = useState<Set<string>>(() => new Set());
  const [confirmBulkQueueDelete, setConfirmBulkQueueDelete] = useState(false);

  useEffect(() => {
    const valid = new Set(d.queue.map((item) => item.nzo_id));
    setSelectedQueueIds((prev) => {
      const next = new Set([...prev].filter((id) => valid.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [d.queue]);

  useEffect(() => {
    const valid = new Set(d.history.map((item) => item.nzo_id));
    setSelectedHistoryIds((prev) => {
      const next = new Set([...prev].filter((id) => valid.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [d.history]);

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-5">
      <PageHeader
        title={t("downloads.title")}
        description={t("downloads.description")}
        actions={
          <>
            <span className="text-xs text-muted-foreground tabular-nums">
              {t("downloads.updatedPrefix")}:{" "}
              {d.lastRefresh ? formatTime(d.lastRefresh, true) : "—"}
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void d.fetchData()}
              disabled={d.isLoading}
            >
              <RefreshCw className={d.isLoading ? "w-4 h-4 animate-spin" : "w-4 h-4"} />
              {d.isLoading ? t("common.refreshing") : t("common.refresh")}
            </Button>
          </>
        }
      />

      <QueueStatusHeader
        summary={d.queueSummary}
        writesEnabled={d.writesEnabled}
        busyGlobal={d.busyGlobal}
        sseConnected={d.sseConnected}
        onToggleGlobalPause={(pause) =>
          void d.runAction(
            { action: pause ? "pause" : "resume", ids: "all" },
            undefined,
            pause ? "Queue konnte nicht pausiert werden." : "Queue konnte nicht fortgesetzt werden."
          )
        }
      />

      <LaneStatusStrip
        lanes={d.lanes}
        speedlimit={d.speedlimit}
        writesEnabled={d.writesEnabled}
        busyGlobal={d.busyGlobal}
        onSetSpeedLimit={(value) =>
          void d.runAction(
            { action: "speedlimit", value },
            undefined,
            "Bandbreitenlimit konnte nicht gesetzt werden.",
            (data) => {
              const kbps = Number(data.speedlimit ?? 0);
              return kbps > 0
                ? `Bandbreitenlimit auf ${kbps} KB/s gesetzt.`
                : "Bandbreitenlimit aufgehoben (unbegrenzt).";
            }
          )
        }
      />

      {(d.readError || d.actionError) && (
        <p role="alert" className="text-sm text-status-error">
          {d.actionError || d.readError}
        </p>
      )}
      {!d.actionError && d.actionNotice && (
        <output className="block text-sm text-muted-foreground">{d.actionNotice}</output>
      )}

      <DownloadsFilterBar
        draft={d.draft}
        filter={d.filter}
        categories={d.categories}
        onDraftChange={d.setDraft}
        onApply={d.applyFilter}
        onReset={d.resetFilter}
      />

      <Card>
        <CardHeader className="pb-3">
          <CardTitle as="h2">Download-Verwaltung</CardTitle>
        </CardHeader>
        <CardContent>
          <Tabs
            value={d.activeTab}
            onValueChange={(value) => d.setActiveTab(value as DownloadsTab)}
          >
            <TabsList className="mb-4">
              <TabsTrigger value="queue" className="tabular-nums">
                Queue ({d.queueMeta.noofslots})
              </TabsTrigger>
              <TabsTrigger value="history" className="tabular-nums">
                History ({d.historyMeta.noofslots})
              </TabsTrigger>
            </TabsList>

            <TabsContent value="queue" className="space-y-3">
              <QueueBulkActionBar
                selectedCount={selectedQueueIds.size}
                categories={d.categories}
                disabled={!d.writesEnabled || d.busyGlobal}
                onPauseSelected={() =>
                  void d.runAction(
                    { action: "pause", ids: [...selectedQueueIds] },
                    undefined,
                    "Auswahl konnte nicht pausiert werden.",
                    () => `${selectedQueueIds.size} Aufträge pausiert.`
                  )
                }
                onResumeSelected={() =>
                  void d.runAction(
                    { action: "resume", ids: [...selectedQueueIds] },
                    undefined,
                    "Auswahl konnte nicht fortgesetzt werden.",
                    () => `${selectedQueueIds.size} Aufträge fortgesetzt.`
                  )
                }
                onPrioritySelected={(priority) =>
                  void d.runAction(
                    { action: "priority", ids: [...selectedQueueIds], priority },
                    undefined,
                    "Priorität konnte nicht aktualisiert werden.",
                    () => `Priorität für ${selectedQueueIds.size} Aufträge aktualisiert.`
                  )
                }
                onCategorySelected={(category) =>
                  void d.runAction(
                    { action: "change_cat", ids: [...selectedQueueIds], category },
                    undefined,
                    "Kategorie konnte nicht geändert werden.",
                    () =>
                      `Kategorie für ${selectedQueueIds.size} Aufträge auf „${category}“ gesetzt.`
                  )
                }
                onDeleteSelected={() => setConfirmBulkQueueDelete(true)}
                onClearSelection={() => setSelectedQueueIds(new Set())}
              />
              <PageControls meta={d.queueMeta} rows={d.queue.length} change={d.setQueueStart} />
              {d.isLoading && d.loadedKey !== d.requestKey ? (
                <TableSkeleton rows={4} columns={6} />
              ) : !d.readError && d.queue.length === 0 ? (
                <EmptyState
                  icon={<Download className="h-5 w-5" />}
                  title="Keine aktiven Downloads"
                  description="Wartende, pausierte und laufende Aufträge erscheinen hier in Echtzeit."
                />
              ) : (
                <QueueTable
                  queue={d.queue}
                  categories={d.categories}
                  writesEnabled={d.writesEnabled}
                  pendingIds={d.pendingIds}
                  selectedIds={selectedQueueIds}
                  onToggleSelect={(id) => setSelectedQueueIds((prev) => toggleSetEntry(prev, id))}
                  onToggleSelectAll={() =>
                    setSelectedQueueIds((prev) =>
                      d.queue.length > 0 && d.queue.every((slot) => prev.has(slot.nzo_id))
                        ? new Set()
                        : new Set(d.queue.map((slot) => slot.nzo_id))
                    )
                  }
                  onPauseItem={(id) =>
                    void d.runAction(
                      { action: "pause", ids: [id] },
                      id,
                      "Pausieren fehlgeschlagen."
                    )
                  }
                  onResumeItem={(id) =>
                    void d.runAction(
                      { action: "resume", ids: [id] },
                      id,
                      "Fortsetzen fehlgeschlagen."
                    )
                  }
                  onChangePriority={(id, priority) =>
                    void d.runAction(
                      { action: "priority", ids: [id], priority },
                      id,
                      "Priorität konnte nicht geändert werden."
                    )
                  }
                  onChangeCategory={(id, category) =>
                    void d.runAction(
                      { action: "change_cat", ids: [id], category },
                      id,
                      "Kategorie konnte nicht geändert werden."
                    )
                  }
                  onReorderItem={(id, targetId) =>
                    void d.runAction(
                      { action: "reorder", id, targetId },
                      id,
                      "Reihenfolge konnte nicht geändert werden."
                    )
                  }
                  onDeleteItem={(id, delFiles) =>
                    void d.runAction(
                      { action: "delete", target: "queue", ids: [id], delFiles },
                      id,
                      "Download konnte nicht entfernt werden."
                    )
                  }
                />
              )}
            </TabsContent>

            <TabsContent value="history" className="space-y-2">
              <PageControls
                meta={d.historyMeta}
                rows={d.history.length}
                change={d.setHistoryStart}
              />
              <HistorySection
                history={d.history}
                completedCount={d.historyCounts.completed}
                failedCount={d.historyCounts.failed}
                writesEnabled={d.writesEnabled}
                busyGlobal={d.busyGlobal}
                pendingIds={d.pendingIds}
                isLoading={d.isLoading}
                isFresh={d.loadedKey === d.requestKey}
                hasReadError={d.readError !== null}
                selectedIds={selectedHistoryIds}
                onToggleSelect={(id) => setSelectedHistoryIds((prev) => toggleSetEntry(prev, id))}
                onToggleSelectAll={() =>
                  setSelectedHistoryIds((prev) =>
                    d.history.length > 0 && d.history.every((slot) => prev.has(slot.nzo_id))
                      ? new Set()
                      : new Set(d.history.map((slot) => slot.nzo_id))
                  )
                }
                onClearSelection={() => setSelectedHistoryIds(new Set())}
                onRetryItem={(id) =>
                  void d.runAction(
                    { action: "retry", id },
                    id,
                    "Erneuter Download wurde nicht bestätigt."
                  )
                }
                onDeleteItem={(id, delFiles) =>
                  void d.runAction(
                    { action: "delete", target: "history", ids: [id], delFiles },
                    id,
                    "Löschen wurde nicht bestätigt."
                  )
                }
                onDeleteSelected={(ids, delFiles) =>
                  void d.runAction(
                    { action: "delete", target: "history", ids, delFiles },
                    undefined,
                    "Ausgewählte Einträge konnten nicht gelöscht werden.",
                    (data) => {
                      setSelectedHistoryIds(new Set());
                      return `${Number(data.deleted ?? ids.length)} History-Einträge gelöscht.`;
                    }
                  )
                }
                onRetryFailed={() =>
                  void d.runAction(
                    { action: "retry_failed" },
                    undefined,
                    "Fehlgeschlagene Downloads konnten nicht neu eingereiht werden.",
                    (data) => {
                      const retried = Number(data.retried ?? 0);
                      const skipped = Number(data.skipped ?? 0);
                      return skipped > 0
                        ? `${retried} fehlgeschlagene Downloads neu eingereiht (${skipped} übersprungen).`
                        : `${retried} fehlgeschlagene Downloads neu eingereiht.`;
                    }
                  )
                }
                onClearCompleted={(delFiles) =>
                  void d.runAction(
                    { action: "delete", target: "history", ids: "completed", delFiles },
                    undefined,
                    "Abgeschlossene Downloads konnten nicht geleert werden.",
                    (data) => `${Number(data.deleted ?? 0)} abgeschlossene Einträge geleert.`
                  )
                }
                onClearFailed={(delFiles) =>
                  void d.runAction(
                    { action: "delete", target: "history", ids: "failed", delFiles },
                    undefined,
                    "Fehlgeschlagene Downloads konnten nicht geleert werden.",
                    (data) => `${Number(data.deleted ?? 0)} fehlgeschlagene Einträge geleert.`
                  )
                }
                onClearAll={(delFiles) =>
                  void d.runAction(
                    { action: "delete", target: "history", ids: "all", delFiles },
                    undefined,
                    "History konnte nicht geleert werden.",
                    (data) => `${Number(data.deleted ?? 0)} History-Einträge geleert.`
                  )
                }
              />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={confirmBulkQueueDelete}
        onOpenChange={setConfirmBulkQueueDelete}
        title={`${selectedQueueIds.size} Queue-Aufträge abbrechen und entfernen?`}
        description="Alle ausgewählten Aufträge werden sofort aus der Queue entfernt; laufende Transfers werden abgebrochen und temporäre Teildateien aufgeräumt."
        confirmLabel="Alle entfernen"
        destructive
        onConfirm={() => {
          const ids = [...selectedQueueIds];
          setConfirmBulkQueueDelete(false);
          setSelectedQueueIds(new Set());
          void d.runAction(
            { action: "delete", target: "queue", ids, delFiles: true },
            undefined,
            "Aufträge konnten nicht entfernt werden.",
            (data) => `${Number(data.deleted ?? ids.length)} Queue-Aufträge entfernt.`
          );
        }}
      />
    </div>
  );
}
