"use client";

import { Fragment, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Pause, Play, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { ProgressBar } from "@/components/shared/progress-bar";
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

function formatQueueSize(mbRaw: string): string {
  const mb = Number.parseFloat(mbRaw);
  return Number.isFinite(mb) && mb > 0 ? `${mbRaw} MB` : "—";
}

function formatQueueEta(status: string, timeleft: string): string {
  const lower = status.toLowerCase();
  if (lower !== "downloading") return "—";
  return timeleft && timeleft !== "0:00:00" ? timeleft : "—";
}

export function QueueTable({
  queue,
  categories,
  writesEnabled,
  pendingIds,
  selectedIds,
  onToggleSelect,
  onToggleSelectAll,
  onPauseItem,
  onResumeItem,
  onChangePriority,
  onChangeCategory,
  onReorderItem,
  onDeleteItem,
}: {
  queue: UiQueueSlot[];
  categories: string[];
  writesEnabled: boolean;
  pendingIds: Set<string>;
  selectedIds: Set<string>;
  onToggleSelect: (id: string) => void;
  onToggleSelectAll: () => void;
  onPauseItem: (id: string) => void;
  onResumeItem: (id: string) => void;
  onChangePriority: (id: string, priority: -1 | 0 | 1 | 2) => void;
  onChangeCategory: (id: string, category: string) => void;
  onReorderItem: (id: string, targetId: string) => void;
  onDeleteItem: (id: string, delFiles: boolean) => void;
}) {
  const [cancelTarget, setCancelTarget] = useState<UiQueueSlot | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const allSelected = queue.length > 0 && queue.every((slot) => selectedIds.has(slot.nzo_id));

  const toggleExpanded = (id: string) =>
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-8">
              <input
                type="checkbox"
                aria-label="Alle angezeigten Queue-Einträge auswählen"
                className="h-4 w-4 rounded border cursor-pointer"
                checked={allSelected}
                onChange={onToggleSelectAll}
              />
            </TableHead>
            <TableHead>Name</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Priorität</TableHead>
            <TableHead>Kategorie</TableHead>
            <TableHead className="w-36">Fortschritt</TableHead>
            <TableHead>Geschw. / Rest</TableHead>
            <TableHead className="w-36 text-right">Aktionen</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {queue.map((item, idx) => {
            const busy = !writesEnabled || pendingIds.has(item.nzo_id);
            const lowerStatus = item.status.toLowerCase();
            const isPaused = lowerStatus === "paused";
            const isConverting = lowerStatus === "converting" || lowerStatus === "extracting";
            const canPause = lowerStatus === "queued" || lowerStatus === "downloading";
            const priorityVal = resolvePriorityValue(item);
            const prevSamePriority =
              idx > 0 && resolvePriorityValue(queue[idx - 1]) === priorityVal
                ? queue[idx - 1]
                : null;
            const nextSamePriority =
              idx < queue.length - 1 && resolvePriorityValue(queue[idx + 1]) === priorityVal
                ? queue[idx + 1]
                : null;
            const pct = Math.max(0, Math.min(100, Number.parseFloat(item.percentage) || 0));
            const categoryOptions = categories.includes(item.cat)
              ? categories
              : [item.cat, ...categories];
            const isExpanded = expandedIds.has(item.nzo_id);

            return (
              <Fragment key={item.nzo_id}>
                <TableRow data-state={selectedIds.has(item.nzo_id) ? "selected" : undefined}>
                  <TableCell>
                    <input
                      type="checkbox"
                      aria-label={`Auswählen: ${item.filename}`}
                      className="h-4 w-4 rounded border cursor-pointer"
                      checked={selectedIds.has(item.nzo_id)}
                      onChange={() => onToggleSelect(item.nzo_id)}
                    />
                  </TableCell>
                  <TableCell className="font-medium max-w-[240px]">
                    <span className="truncate block" title={item.filename}>
                      {item.filename}
                    </span>
                  </TableCell>
                  <TableCell>{getStatusBadge(item.status)}</TableCell>
                  <TableCell>
                    <Select
                      aria-label={`Priorität für ${item.filename}`}
                      className="h-8 w-auto px-2 text-xs"
                      value={priorityVal}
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
                    </Select>
                  </TableCell>
                  <TableCell>
                    <Select
                      aria-label={`Kategorie für ${item.filename}`}
                      className="h-8 w-auto px-2 text-xs"
                      value={item.cat}
                      disabled={busy}
                      onChange={(event) => onChangeCategory(item.nzo_id, event.target.value)}
                    >
                      {categoryOptions.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </Select>
                  </TableCell>
                  <TableCell className="whitespace-nowrap tabular-nums">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium">{pct}%</span>
                        <span className="text-muted-foreground">{formatQueueSize(item.mb)}</span>
                      </div>
                      <ProgressBar
                        value={pct}
                        indeterminate={isConverting && pct === 0}
                        variant={isPaused ? "warning" : isConverting ? "info" : "default"}
                        ariaLabel={`Fortschritt ${item.filename}`}
                      />
                    </div>
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-xs tabular-nums">
                    <span className="block">{item.speed || "—"}</span>
                    <span className="text-muted-foreground">
                      {formatQueueEta(item.status, item.timeleft)}
                    </span>
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center justify-end gap-0.5">
                      {isPaused ? (
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          disabled={busy}
                          onClick={() => onResumeItem(item.nzo_id)}
                          title="Auftrag fortsetzen"
                          aria-label={`Fortsetzen: ${item.filename}`}
                        >
                          <Play className="w-3.5 h-3.5" />
                        </Button>
                      ) : (
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          disabled={busy || !canPause}
                          onClick={() => onPauseItem(item.nzo_id)}
                          title={
                            canPause
                              ? "Auftrag pausieren"
                              : "Laufendes Muxing kann nicht pausiert werden"
                          }
                          aria-label={`Pausieren: ${item.filename}`}
                        >
                          <Pause className="w-3.5 h-3.5" />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        disabled={busy || !prevSamePriority}
                        onClick={() =>
                          prevSamePriority && onReorderItem(item.nzo_id, prevSamePriority.nzo_id)
                        }
                        title="In Queue nach oben verschieben"
                        aria-label={`Nach oben: ${item.filename}`}
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        disabled={busy || !nextSamePriority}
                        onClick={() =>
                          nextSamePriority && onReorderItem(item.nzo_id, nextSamePriority.nzo_id)
                        }
                        title="In Queue nach unten verschieben"
                        aria-label={`Nach unten: ${item.filename}`}
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-expanded={isExpanded}
                        aria-label={`Diagnose für ${item.filename}`}
                        title="Diagnose ein-/ausblenden"
                        onClick={() => toggleExpanded(item.nzo_id)}
                      >
                        {isExpanded ? (
                          <ChevronDown className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5" />
                        )}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        disabled={busy}
                        onClick={() => setCancelTarget(item)}
                        title="Download abbrechen und entfernen"
                        aria-label={`Abbrechen: ${item.filename}`}
                      >
                        <Trash2 className="w-3.5 h-3.5 text-status-error" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
                {isExpanded && (
                  <TableRow className="bg-muted/30 hover:bg-muted/30">
                    <TableCell colSpan={8} className="py-3 px-4">
                      <JobDiagnosis id={item.nzo_id} />
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>

      <ConfirmDialog
        open={cancelTarget !== null}
        onOpenChange={(open) => {
          if (!open) setCancelTarget(null);
        }}
        title="Download abbrechen und entfernen?"
        description={`Der Auftrag „${cancelTarget?.filename ?? ""}“ wird sofort aus der Queue entfernt. Ein laufender Transfer wird abgebrochen und temporäre Teildateien werden aufgeräumt.`}
        confirmLabel="Abbrechen & entfernen"
        cancelLabel="Behalten"
        destructive
        onConfirm={() => {
          if (!cancelTarget) return;
          onDeleteItem(cancelTarget.nzo_id, true);
          setCancelTarget(null);
        }}
      />
    </>
  );
}
