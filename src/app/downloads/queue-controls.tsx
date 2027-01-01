"use client";

import { useEffect, useState } from "react";
import { Pause, Play, Trash2, HardDrive, AlertTriangle, Gauge } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { getStatusBadge } from "@/components/shared/status-badge";
import { JobDiagnosis } from "@/components/job-diagnosis";

export interface UiQueueSlot {
  nzo_id: string;
  filename: string;
  status: string;
  percentage: string;
  timeleft: string;
  cat: string;
  mb: string;
  mbleft: string;
  speed: string;
  priority?: string;
  priorityValue?: number;
  transport?: "mp4" | "hls" | "youtube";
}

export interface UiQueueSummary {
  status: "Downloading" | "Paused" | "Idle";
  paused: boolean;
  speed: string;
  speedlimit?: string;
  mb: string;
  mbleft: string;
  diskspace1: string;
  diskspacetotal1: string;
  diskspace2?: string;
  diskspacetotal2?: string;
}

const PRIORITY_OPTIONS: Array<{ value: -1 | 0 | 1 | 2; label: string; sabLabel: string }> = [
  { value: -1, label: "Niedrig", sabLabel: "Low" },
  { value: 0, label: "Normal", sabLabel: "Normal" },
  { value: 1, label: "Hoch", sabLabel: "High" },
  { value: 2, label: "Sofort", sabLabel: "Force" },
];

const SPEED_LIMIT_PRESETS: Array<{ kbps: number; label: string }> = [
  { kbps: 0, label: "Unbegrenzt" },
  { kbps: 1024, label: "1 MB/s" },
  { kbps: 2048, label: "2 MB/s" },
  { kbps: 5120, label: "5 MB/s" },
  { kbps: 10240, label: "10 MB/s" },
  { kbps: 25600, label: "25 MB/s" },
];

const TRANSPORT_LABELS: Record<"mp4" | "hls" | "youtube", string> = {
  mp4: "MP4",
  hls: "HLS",
  youtube: "YouTube",
};

function resolvePriorityValue(item: UiQueueSlot): -1 | 0 | 1 | 2 {
  if (typeof item.priorityValue === "number") {
    if (item.priorityValue >= 2) return 2;
    if (item.priorityValue === 1) return 1;
    if (item.priorityValue <= -1) return -1;
    return 0;
  }
  const found = PRIORITY_OPTIONS.find((opt) => opt.sabLabel === item.priority);
  return found ? found.value : 0;
}

function parseGb(raw: string): number {
  const num = Number.parseFloat(raw);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function parsePercent(raw: string): number {
  const num = Number.parseFloat(raw);
  if (!Number.isFinite(num)) return 0;
  return Math.min(100, Math.max(0, Math.round(num)));
}

function parseSpeedLimitKbps(raw?: string): number {
  const num = Number.parseInt(raw ?? "0", 10);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function formatKbpsLabel(kbps: number): string {
  if (kbps <= 0) return "Unbegrenzt";
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(kbps % 1024 === 0 ? 0 : 1)} MB/s`;
  return `${kbps} KB/s`;
}

export function QueueStatusHeader({
  summary,
  writesEnabled,
  busyGlobal,
  sseConnected,
  onToggleGlobalPause,
  onChangeSpeedLimit,
}: {
  summary: UiQueueSummary;
  writesEnabled: boolean;
  busyGlobal: boolean;
  sseConnected: boolean;
  onToggleGlobalPause: (pause: boolean) => void;
  onChangeSpeedLimit?: (kbps: number) => void;
}) {
  const freeGb = parseGb(summary.diskspace2 ?? summary.diskspace1);
  const totalGb = parseGb(summary.diskspacetotal2 ?? summary.diskspacetotal1);
  const usedPercent =
    totalGb > 0 ? Math.min(100, Math.max(0, Math.round(((totalGb - freeGb) / totalGb) * 100))) : 0;
  const lowDisk = totalGb > 0 && freeGb < 2;
  const activeLimitKbps = parseSpeedLimitKbps(summary.speedlimit);
  const hasCustomLimit =
    activeLimitKbps > 0 && !SPEED_LIMIT_PRESETS.some((preset) => preset.kbps === activeLimitKbps);

  return (
    <div className="space-y-3">
      {!writesEnabled && (
        <output className="flex items-center gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
          <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <span>
            <strong>Wartungsmodus aktiv:</strong> Schreibvorgänge sind serverseitig deaktiviert (
            <code>PINGUFUNK_WRITES_ENABLED=0</code>). Queue-Aktionen sind schreibgeschützt.
          </span>
        </output>
      )}

      {summary.paused && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
          <output className="flex items-center gap-2">
            <Pause className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              <strong>Queue ist pausiert.</strong> Wartende Aufträge starten erst wieder nach dem
              Fortsetzen. Aufträge mit Priorität „Sofort“ laufen weiterhin.
            </span>
          </output>
          <Button
            size="sm"
            variant="default"
            disabled={!writesEnabled || busyGlobal}
            onClick={() => onToggleGlobalPause(false)}
          >
            <Play className="w-4 h-4 mr-1" />
            Queue fortsetzen
          </Button>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 rounded-lg border bg-card p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">Queue-Status</p>
            <div className="flex items-center gap-2">
              <Badge variant={summary.paused ? "outline" : "secondary"}>
                {summary.status === "Downloading"
                  ? "Aktiv"
                  : summary.status === "Paused"
                    ? "Pausiert"
                    : "Bereit"}
              </Badge>
              <Badge variant="outline" className="text-xs font-normal">
                {sseConnected ? "Live (SSE)" : "Polling"}
              </Badge>
            </div>
          </div>
          <Button
            variant={summary.paused ? "default" : "outline"}
            size="sm"
            disabled={!writesEnabled || busyGlobal}
            onClick={() => onToggleGlobalPause(!summary.paused)}
          >
            {summary.paused ? (
              <>
                <Play className="w-4 h-4 mr-1" />
                Fortsetzen
              </>
            ) : (
              <>
                <Pause className="w-4 h-4 mr-1" />
                Pausieren
              </>
            )}
          </Button>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">Transfer</p>
            {onChangeSpeedLimit ? (
              <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                <Gauge className="w-3.5 h-3.5 shrink-0" />
                <span className="sr-only">Download-Geschwindigkeitslimit</span>
                <select
                  aria-label="Download-Geschwindigkeitslimit"
                  title="Globales Geschwindigkeitslimit (ein aktives Zeitfenster-Limit hat Vorrang)"
                  className="h-6 rounded border bg-background px-1.5 text-xs text-foreground"
                  value={String(activeLimitKbps)}
                  disabled={!writesEnabled || busyGlobal}
                  onChange={(event) => onChangeSpeedLimit(Number(event.target.value))}
                >
                  {SPEED_LIMIT_PRESETS.map((preset) => (
                    <option key={preset.kbps} value={String(preset.kbps)}>
                      {preset.label}
                    </option>
                  ))}
                  {hasCustomLimit && (
                    <option value={String(activeLimitKbps)}>
                      {formatKbpsLabel(activeLimitKbps)} (aktiv)
                    </option>
                  )}
                </select>
              </label>
            ) : activeLimitKbps > 0 ? (
              <Badge variant="outline" className="text-[11px]">
                Limit: {formatKbpsLabel(activeLimitKbps)}
              </Badge>
            ) : null}
          </div>
          <p className="text-sm font-medium">
            {summary.speed || "0 B/s"} · {summary.mbleft} MB verbleibend
          </p>
          <p className="text-xs text-muted-foreground">Gesamt in Queue: {summary.mb} MB</p>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="inline-flex items-center gap-1 text-muted-foreground">
              <HardDrive className="w-3.5 h-3.5" />
              Speicherplatz
            </span>
            <span className={lowDisk ? "font-medium text-destructive" : "text-muted-foreground"}>
              {totalGb > 0 ? `${freeGb.toFixed(1)} / ${totalGb.toFixed(1)} GB frei` : "unbekannt"}
            </span>
          </div>
          <progress
            aria-label="Belegter Speicherplatz"
            value={usedPercent}
            max={100}
            className={`block h-2 w-full overflow-hidden rounded-full [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full ${
              lowDisk
                ? "[&::-webkit-progress-value]:bg-destructive [&::-moz-progress-bar]:bg-destructive"
                : "[&::-webkit-progress-value]:bg-primary [&::-moz-progress-bar]:bg-primary"
            }`}
          />
          {totalGb > 0 && (
            <p className="text-[11px] text-muted-foreground">{usedPercent}% belegt</p>
          )}
        </div>
      </div>
    </div>
  );
}

export function QueueTable({
  queue,
  categories,
  writesEnabled,
  busyGlobal = false,
  pendingIds,
  onPauseItem,
  onResumeItem,
  onChangePriority,
  onChangeCategory,
  onDeleteItem,
  onBulkPause,
  onBulkResume,
  onBulkPriority,
  onBulkCategory,
  onBulkDelete,
}: {
  queue: UiQueueSlot[];
  categories: string[];
  writesEnabled: boolean;
  busyGlobal?: boolean;
  pendingIds: Set<string>;
  onPauseItem: (id: string) => void;
  onResumeItem: (id: string) => void;
  onChangePriority: (id: string, priority: -1 | 0 | 1 | 2) => void;
  onChangeCategory: (id: string, category: string) => void;
  onDeleteItem: (id: string, delFiles: boolean) => void;
  onBulkPause?: (ids: string[]) => void;
  onBulkResume?: (ids: string[]) => void;
  onBulkPriority?: (ids: string[], priority: -1 | 0 | 1 | 2) => void;
  onBulkCategory?: (ids: string[], category: string) => void;
  onBulkDelete?: (ids: string[], delFiles: boolean) => void;
}) {
  const [cancelTarget, setCancelTarget] = useState<UiQueueSlot | null>(null);
  const [bulkCancelOpen, setBulkCancelOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  const supportsBulk = Boolean(
    onBulkPause || onBulkResume || onBulkPriority || onBulkCategory || onBulkDelete
  );

  // Drop stale selections whenever items leave the visible queue page.
  useEffect(() => {
    const visible = new Set(queue.map((slot) => slot.nzo_id));
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [queue]);

  const selectedList = queue.filter((slot) => selectedIds.has(slot.nzo_id)).map((s) => s.nzo_id);
  const allSelected = queue.length > 0 && selectedList.length === queue.length;

  const toggleAll = () => {
    if (allSelected) setSelectedIds(new Set());
    else setSelectedIds(new Set(queue.map((slot) => slot.nzo_id)));
  };

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <>
      {supportsBulk && selectedList.length > 0 && (
        <section
          aria-label="Massenaktionen für ausgewählte Aufträge"
          className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-xs"
        >
          <span className="font-medium">
            {selectedList.length === 1
              ? "1 Auftrag ausgewählt"
              : `${selectedList.length} Aufträge ausgewählt`}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {onBulkPause && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!writesEnabled || busyGlobal}
                onClick={() => onBulkPause(selectedList)}
              >
                <Pause className="w-3.5 h-3.5 mr-1" />
                Pausieren
              </Button>
            )}
            {onBulkResume && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!writesEnabled || busyGlobal}
                onClick={() => onBulkResume(selectedList)}
              >
                <Play className="w-3.5 h-3.5 mr-1" />
                Fortsetzen
              </Button>
            )}
            {onBulkPriority && (
              <select
                aria-label="Priorität für Auswahl setzen"
                className="h-8 rounded-md border bg-background px-2 text-xs"
                value=""
                disabled={!writesEnabled || busyGlobal}
                onChange={(event) => {
                  if (!event.target.value) return;
                  onBulkPriority(selectedList, Number(event.target.value) as -1 | 0 | 1 | 2);
                }}
              >
                <option value="">Priorität setzen…</option>
                {PRIORITY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            )}
            {onBulkCategory && categories.length > 0 && (
              <select
                aria-label="Kategorie für Auswahl setzen"
                className="h-8 rounded-md border bg-background px-2 text-xs"
                value=""
                disabled={!writesEnabled || busyGlobal}
                onChange={(event) => {
                  if (!event.target.value) return;
                  onBulkCategory(selectedList, event.target.value);
                }}
              >
                <option value="">Kategorie setzen…</option>
                {categories.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            )}
            {onBulkDelete && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="text-destructive"
                disabled={!writesEnabled || busyGlobal}
                onClick={() => setBulkCancelOpen(true)}
              >
                <Trash2 className="w-3.5 h-3.5 mr-1" />
                Abbrechen ({selectedList.length})
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setSelectedIds(new Set())}
            >
              Auswahl aufheben
            </Button>
          </div>
        </section>
      )}

      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              {supportsBulk && (
                <TableHead className="w-10">
                  <input
                    type="checkbox"
                    aria-label="Alle Aufträge auf dieser Seite auswählen"
                    checked={allSelected}
                    onChange={toggleAll}
                    className="h-4 w-4 rounded border accent-primary"
                  />
                </TableHead>
              )}
              <TableHead>Name</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Priorität</TableHead>
              <TableHead>Kategorie</TableHead>
              <TableHead>Fortschritt</TableHead>
              <TableHead>Geschw. / Rest</TableHead>
              <TableHead className="w-28">Aktionen</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {queue.map((item) => {
              const busy = !writesEnabled || busyGlobal || pendingIds.has(item.nzo_id);
              const lowerStatus = item.status.toLowerCase();
              const isPaused = lowerStatus === "paused";
              const isPausable = lowerStatus === "queued" || lowerStatus === "downloading";
              const pct = parsePercent(item.percentage);
              const categoryOptions = categories.includes(item.cat)
                ? categories
                : [item.cat, ...categories];

              return (
                <TableRow key={item.nzo_id}>
                  {supportsBulk && (
                    <TableCell>
                      <input
                        type="checkbox"
                        aria-label={`Auftrag ${item.filename} auswählen`}
                        checked={selectedIds.has(item.nzo_id)}
                        onChange={() => toggleOne(item.nzo_id)}
                        className="h-4 w-4 rounded border accent-primary"
                      />
                    </TableCell>
                  )}
                  <TableCell className="font-medium max-w-xs">
                    <span className="truncate block" title={item.filename}>
                      {item.filename}
                    </span>
                    <JobDiagnosis id={item.nzo_id} />
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1">
                      {getStatusBadge(item.status)}
                      {item.transport && (
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-mono">
                          {TRANSPORT_LABELS[item.transport]}
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <select
                      aria-label={`Priorität für ${item.filename}`}
                      className="h-8 rounded-md border bg-background px-2 text-xs"
                      value={resolvePriorityValue(item)}
                      disabled={busy}
                      onChange={(event) =>
                        onChangePriority(item.nzo_id, Number(event.target.value) as -1 | 0 | 1 | 2)
                      }
                    >
                      {PRIORITY_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </TableCell>
                  <TableCell>
                    <select
                      aria-label={`Kategorie für ${item.filename}`}
                      className="h-8 rounded-md border bg-background px-2 text-xs"
                      value={item.cat}
                      disabled={busy}
                      onChange={(event) => onChangeCategory(item.nzo_id, event.target.value)}
                    >
                      {categoryOptions.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  </TableCell>
                  <TableCell className="whitespace-nowrap min-w-28">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium">{item.percentage}%</span>
                      <span className="text-muted-foreground">{item.mb} MB</span>
                    </div>
                    <progress
                      aria-label={`Fortschritt für ${item.filename}`}
                      value={pct}
                      max={100}
                      className={`mt-1 block h-1.5 w-full overflow-hidden rounded-full [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full ${
                        isPaused
                          ? "[&::-webkit-progress-value]:bg-amber-500 [&::-moz-progress-bar]:bg-amber-500"
                          : "[&::-webkit-progress-value]:bg-primary [&::-moz-progress-bar]:bg-primary"
                      }`}
                    />
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-xs">
                    {lowerStatus === "downloading" ? (
                      <>
                        <span className="block">{item.speed?.trim() || "–"}</span>
                        <span className="text-muted-foreground">
                          {item.timeleft && item.timeleft !== "0:00:00" ? item.timeleft : "–"}
                        </span>
                      </>
                    ) : (
                      <span className="text-muted-foreground">–</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      {isPaused ? (
                        <Button
                          variant="ghost"
                          size="icon"
                          disabled={busy}
                          onClick={() => onResumeItem(item.nzo_id)}
                          title="Auftrag fortsetzen"
                          aria-label={`Fortsetzen: ${item.filename}`}
                        >
                          <Play className="w-4 h-4" />
                        </Button>
                      ) : (
                        <Button
                          variant="ghost"
                          size="icon"
                          disabled={busy || !isPausable}
                          onClick={() => onPauseItem(item.nzo_id)}
                          title={
                            isPausable
                              ? "Auftrag pausieren"
                              : "Während der Konvertierung nicht pausierbar"
                          }
                          aria-label={`Pausieren: ${item.filename}`}
                        >
                          <Pause className="w-4 h-4" />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={busy}
                        onClick={() => setCancelTarget(item)}
                        title="Download abbrechen und entfernen"
                        aria-label={`Abbrechen: ${item.filename}`}
                      >
                        <Trash2 className="w-4 h-4 text-destructive" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <AlertDialog
        open={cancelTarget !== null}
        onOpenChange={(open) => {
          if (!open) setCancelTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Download abbrechen und entfernen?</AlertDialogTitle>
            <AlertDialogDescription>
              Der Auftrag <strong>{cancelTarget?.filename}</strong> wird sofort aus der Queue
              entfernt. Ein laufender Transfer wird abgebrochen und temporäre Teildateien werden
              aufgeräumt.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Behalten</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (cancelTarget) {
                  onDeleteItem(cancelTarget.nzo_id, true);
                  setCancelTarget(null);
                }
              }}
            >
              Abbrechen &amp; entfernen
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={bulkCancelOpen && selectedList.length > 0}
        onOpenChange={(open) => setBulkCancelOpen(open)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {selectedList.length} ausgewählte Downloads abbrechen?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Alle {selectedList.length} ausgewählten Aufträge werden aus der Queue entfernt.
              Laufende Transfers werden abgebrochen und temporäre Teildateien aufgeräumt.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Behalten</AlertDialogCancel>
            <AlertDialogAction
              disabled={selectedList.length === 0}
              onClick={() => {
                const ids = [...selectedList];
                setBulkCancelOpen(false);
                setSelectedIds(new Set());
                if (ids.length === 0) return;
                onBulkDelete?.(ids, true);
              }}
            >
              Alle abbrechen &amp; entfernen
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
