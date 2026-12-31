"use client";

import { Fragment, useState } from "react";
import { ChevronDown, ChevronRight, Folder, History, RotateCcw, Trash2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { EmptyState } from "@/components/shared/empty-state";
import { TableSkeleton } from "@/components/shared/skeletons";
import { getStatusBadge } from "@/components/shared/status-badge";
import { JobDiagnosis } from "@/components/job-diagnosis";
import { formatSize } from "@/lib/formatters";
import { HistoryBulkActionBar } from "./bulk-action-bar";
import { HistoryDeleteDialogs, type HistoryBulkClearMode } from "./history-dialogs";

export interface HistorySlot {
  nzo_id: string;
  name: string;
  status: string;
  completed: number;
  category: string;
  storage: string;
  bytes: number;
  fail_message: string;
}

function formatCompletedAt(epochSeconds: number): string {
  if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) return "—";
  return new Date(epochSeconds * 1000).toLocaleDateString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function shortFailPreview(raw: string): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  return !clean ? "" : clean.length > 90 ? `${clean.slice(0, 87)}…` : clean;
}

export function HistorySection({
  history,
  completedCount,
  failedCount,
  writesEnabled,
  busyGlobal,
  pendingIds,
  isLoading,
  isFresh,
  hasReadError,
  selectedIds = new Set<string>(),
  onToggleSelect,
  onToggleSelectAll,
  onClearSelection,
  onRetryItem,
  onDeleteItem,
  onDeleteSelected,
  onRetryFailed,
  onClearCompleted,
  onClearFailed,
  onClearAll,
}: {
  history: HistorySlot[];
  completedCount: number;
  failedCount: number;
  writesEnabled: boolean;
  busyGlobal: boolean;
  pendingIds: Set<string>;
  isLoading: boolean;
  isFresh: boolean;
  hasReadError: boolean;
  selectedIds?: Set<string>;
  onToggleSelect?: (id: string) => void;
  onToggleSelectAll?: () => void;
  onClearSelection?: () => void;
  onRetryItem: (id: string) => void;
  onDeleteItem: (id: string, delFiles: boolean) => void;
  onDeleteSelected?: (ids: string[], delFiles: boolean) => void;
  onRetryFailed: () => void;
  onClearCompleted: (delFiles: boolean) => void;
  onClearFailed?: (delFiles: boolean) => void;
  onClearAll?: (delFiles: boolean) => void;
}) {
  const [bulkMode, setBulkMode] = useState<HistoryBulkClearMode | null>(null);
  const [pendingDeleteItem, setPendingDeleteItem] = useState<HistorySlot | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const totalCount = completedCount + failedCount;
  const selectable = Boolean(onToggleSelect && onToggleSelectAll);
  const allSelected = history.length > 0 && history.every((slot) => selectedIds.has(slot.nzo_id));

  const toggleExpanded = (id: string) =>
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
        <p className="text-xs text-muted-foreground tabular-nums">
          Bestand gesamt: {completedCount} abgeschlossen · {failedCount} fehlgeschlagen
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          {failedCount > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!writesEnabled || busyGlobal}
              onClick={onRetryFailed}
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Alle fehlgeschlagenen wiederholen
            </Button>
          )}
          {onClearFailed && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!writesEnabled || busyGlobal || failedCount === 0}
              onClick={() => setBulkMode("failed")}
            >
              <Trash2 className="w-3.5 h-3.5" />
              Fehlgeschlagene leeren
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!writesEnabled || busyGlobal || completedCount === 0}
            onClick={() => setBulkMode("completed")}
          >
            <Trash2 className="w-3.5 h-3.5" />
            Abgeschlossene leeren
          </Button>
          {onClearAll && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!writesEnabled || busyGlobal || totalCount === 0}
              onClick={() => setBulkMode("all")}
            >
              <Trash2 className="w-3.5 h-3.5" />
              Gesamte History leeren
            </Button>
          )}
        </div>
      </div>

      {selectable && onDeleteSelected && onClearSelection && (
        <HistoryBulkActionBar
          selectedCount={selectedIds.size}
          disabled={!writesEnabled || busyGlobal}
          onDeleteSelected={() => setBulkMode("selected")}
          onClearSelection={onClearSelection}
        />
      )}

      {isLoading && !isFresh ? (
        <TableSkeleton rows={4} columns={6} />
      ) : !hasReadError && history.length === 0 ? (
        <EmptyState
          icon={<History className="h-5 w-5" />}
          title="Keine Downloads in der History"
          description="Abgeschlossene und fehlgeschlagene Downloads erscheinen hier mit Kategorie, Zielpfad und Diagnose."
        />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              {selectable && (
                <TableHead className="w-10">
                  <input
                    type="checkbox"
                    aria-label="Alle angezeigten History-Einträge auswählen"
                    className="h-4 w-4 rounded border cursor-pointer"
                    checked={allSelected}
                    onChange={onToggleSelectAll}
                  />
                </TableHead>
              )}
              <TableHead>Name</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Kategorie</TableHead>
              <TableHead>Zielpfad</TableHead>
              <TableHead>Abgeschlossen</TableHead>
              <TableHead>Größe</TableHead>
              <TableHead className="w-28">Aktionen</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {history.map((item) => {
              const isExpanded = expandedIds.has(item.nzo_id);
              const failPreview = shortFailPreview(item.fail_message);
              return (
                <Fragment key={item.nzo_id}>
                  <TableRow data-state={selectedIds.has(item.nzo_id) ? "selected" : undefined}>
                    {selectable && (
                      <TableCell>
                        <input
                          type="checkbox"
                          aria-label={`Auswählen: ${item.name}`}
                          className="h-4 w-4 rounded border cursor-pointer"
                          checked={selectedIds.has(item.nzo_id)}
                          onChange={() => onToggleSelect?.(item.nzo_id)}
                        />
                      </TableCell>
                    )}
                    <TableCell className="font-medium max-w-xs">
                      <span className="truncate block" title={item.name}>
                        {item.name}
                      </span>
                      {failPreview && (
                        <span
                          className="block truncate text-xs text-status-error mt-0.5"
                          title={item.fail_message}
                        >
                          {failPreview}
                        </span>
                      )}
                    </TableCell>
                    <TableCell>{getStatusBadge(item.status)}</TableCell>
                    <TableCell>
                      <Badge variant="outline" className="text-xs font-normal">
                        {item.category || "default"}
                      </Badge>
                    </TableCell>
                    <TableCell className="max-w-[200px] text-xs text-muted-foreground">
                      {item.storage ? (
                        <span
                          className="inline-flex items-center gap-1 max-w-full"
                          title={item.storage}
                        >
                          <Folder className="h-3 w-3 shrink-0" />
                          <span className="truncate font-mono">{item.storage}</span>
                        </span>
                      ) : (
                        "—"
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs tabular-nums">
                      {formatCompletedAt(item.completed)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs tabular-nums">
                      {item.bytes > 0 ? formatSize(item.bytes) : "—"}
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-0.5">
                        {item.status.toLowerCase() === "failed" && (
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Erneut versuchen: ${item.name}`}
                            onClick={() => onRetryItem(item.nzo_id)}
                            title="Erneut versuchen"
                            disabled={!writesEnabled || pendingIds.has(item.nzo_id)}
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-expanded={isExpanded}
                          aria-label={`Diagnose für ${item.name}`}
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
                          aria-label={`Eintrag ${item.name} löschen`}
                          onClick={() => setPendingDeleteItem(item)}
                          title="Löschen"
                          disabled={!writesEnabled || pendingIds.has(item.nzo_id)}
                        >
                          <X className="w-3.5 h-3.5" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                  {isExpanded && (
                    <TableRow className="bg-muted/30 hover:bg-muted/30">
                      <TableCell colSpan={selectable ? 8 : 7} className="py-3 px-4">
                        <JobDiagnosis id={item.nzo_id} />
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      )}

      <HistoryDeleteDialogs
        bulkMode={bulkMode}
        onCloseBulk={() => setBulkMode(null)}
        completedCount={completedCount}
        failedCount={failedCount}
        selectedCount={selectedIds.size}
        pendingDeleteItem={pendingDeleteItem}
        onCloseSingle={() => setPendingDeleteItem(null)}
        onConfirmBulk={(mode, delFiles) => {
          if (mode === "completed") onClearCompleted(delFiles);
          else if (mode === "failed") onClearFailed?.(delFiles);
          else if (mode === "all") onClearAll?.(delFiles);
          else if (mode === "selected") onDeleteSelected?.([...selectedIds], delFiles);
        }}
        onConfirmSingle={onDeleteItem}
      />
    </div>
  );
}
