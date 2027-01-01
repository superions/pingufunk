"use client";

import { useState } from "react";
import { Pause, Play, Trash2, HardDrive, AlertTriangle } from "lucide-react";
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
}

export interface UiQueueSummary {
  status: "Downloading" | "Paused" | "Idle";
  paused: boolean;
  speed: string;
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

export function QueueStatusHeader({
  summary,
  writesEnabled,
  busyGlobal,
  sseConnected,
  onToggleGlobalPause,
}: {
  summary: UiQueueSummary;
  writesEnabled: boolean;
  busyGlobal: boolean;
  sseConnected: boolean;
  onToggleGlobalPause: (pause: boolean) => void;
}) {
  const freeGb = parseGb(summary.diskspace2 ?? summary.diskspace1);
  const totalGb = parseGb(summary.diskspacetotal2 ?? summary.diskspacetotal1);
  const usedPercent =
    totalGb > 0 ? Math.min(100, Math.max(0, Math.round(((totalGb - freeGb) / totalGb) * 100))) : 0;
  const lowDisk = totalGb > 0 && freeGb < 2;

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
        <output className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
          <div className="flex items-center gap-2">
            <Pause className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              <strong>Queue ist pausiert.</strong> Wartende Aufträge starten erst wieder nach dem
              Fortsetzen.
            </span>
          </div>
          <Button
            size="sm"
            variant="default"
            disabled={!writesEnabled || busyGlobal}
            onClick={() => onToggleGlobalPause(false)}
          >
            <Play className="w-4 h-4 mr-1" />
            Queue fortsetzen
          </Button>
        </output>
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
          <p className="text-xs text-muted-foreground">Transfer</p>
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
          <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
            <div
              className={`h-full transition-all ${lowDisk ? "bg-destructive" : "bg-primary"}`}
              style={{ width: `${usedPercent}%` }}
            />
          </div>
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
  pendingIds,
  onPauseItem,
  onResumeItem,
  onChangePriority,
  onChangeCategory,
  onDeleteItem,
}: {
  queue: UiQueueSlot[];
  categories: string[];
  writesEnabled: boolean;
  pendingIds: Set<string>;
  onPauseItem: (id: string) => void;
  onResumeItem: (id: string) => void;
  onChangePriority: (id: string, priority: -1 | 0 | 1 | 2) => void;
  onChangeCategory: (id: string, category: string) => void;
  onDeleteItem: (id: string, delFiles: boolean) => void;
}) {
  const [cancelTarget, setCancelTarget] = useState<UiQueueSlot | null>(null);

  return (
    <>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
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
              const busy = !writesEnabled || pendingIds.has(item.nzo_id);
              const lowerStatus = item.status.toLowerCase();
              const isPaused = lowerStatus === "paused";
              const isPausable = lowerStatus === "queued" || lowerStatus === "downloading";
              const categoryOptions = categories.includes(item.cat)
                ? categories
                : [item.cat, ...categories];

              return (
                <TableRow key={item.nzo_id}>
                  <TableCell className="font-medium max-w-xs">
                    <span className="truncate block" title={item.filename}>
                      {item.filename}
                    </span>
                    <JobDiagnosis id={item.nzo_id} />
                  </TableCell>
                  <TableCell>{getStatusBadge(item.status)}</TableCell>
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
                  <TableCell className="whitespace-nowrap">
                    <span className="font-medium">{item.percentage}%</span>
                    <span className="block text-xs text-muted-foreground">{item.mb} MB</span>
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
    </>
  );
}
