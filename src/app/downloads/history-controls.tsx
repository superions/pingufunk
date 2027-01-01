"use client";

import { useState } from "react";
import { RotateCcw, Trash2, X } from "lucide-react";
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
import { formatSize } from "@/lib/formatters";
import { getStatusBadge } from "@/components/shared/status-badge";
import { JobDiagnosis } from "@/components/job-diagnosis";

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

type ClearHistoryScope = "completed" | "failed" | "all";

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
  onRetryItem,
  onDeleteItem,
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
  onRetryItem: (id: string) => void;
  onDeleteItem: (id: string, delFiles: boolean) => void;
  onRetryFailed: () => void;
  onClearCompleted: (delFiles: boolean) => void;
  onClearFailed?: (delFiles: boolean) => void;
  onClearAll?: (delFiles: boolean) => void;
}) {
  const [clearScope, setClearScope] = useState<ClearHistoryScope | null>(null);
  const [deleteFilesOnClear, setDeleteFilesOnClear] = useState(false);
  const [pendingDeleteItem, setPendingDeleteItem] = useState<HistorySlot | null>(null);
  const [deleteFilesOnItem, setDeleteFilesOnItem] = useState(false);

  const totalCount = completedCount + failedCount;

  const openClearDialog = (scope: ClearHistoryScope) => {
    setDeleteFilesOnClear(false);
    setClearScope(scope);
  };

  const clearDialogCopy =
    clearScope === "failed"
      ? {
          title: "Fehlgeschlagene Downloads leeren?",
          description: `Es werden alle fehlgeschlagenen Einträge (${failedCount}) aus der Download-History entfernt. Abgeschlossene Einträge und aktive Queue-Aufträge bleiben unberührt.`,
          confirmLabel: "Fehlgeschlagene leeren",
        }
      : clearScope === "all"
        ? {
            title: "Gesamte Download-History leeren?",
            description: `Es werden alle ${totalCount} Einträge (${completedCount} abgeschlossen, ${failedCount} fehlgeschlagen) aus der Download-History entfernt. Aktive Queue-Aufträge bleiben unberührt.`,
            confirmLabel: "Alle leeren",
          }
        : {
            title: "Abgeschlossene Downloads leeren?",
            description: `Es werden alle abgeschlossenen Einträge (${completedCount}) aus der Download-History entfernt. Fehlgeschlagene Einträge und aktive Queue-Aufträge bleiben unberührt.`,
            confirmLabel: "Abgeschlossene leeren",
          };

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 my-3">
        <p className="text-xs text-muted-foreground">
          Bestand gesamt: {completedCount} abgeschlossen · {failedCount} fehlgeschlagen
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {failedCount > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!writesEnabled || busyGlobal}
              onClick={onRetryFailed}
            >
              <RotateCcw className="w-4 h-4 mr-1.5" />
              Alle fehlgeschlagenen wiederholen
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!writesEnabled || busyGlobal || completedCount === 0}
            onClick={() => openClearDialog("completed")}
          >
            <Trash2 className="w-4 h-4 mr-1.5" />
            Abgeschlossene leeren
          </Button>
          {onClearFailed && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!writesEnabled || busyGlobal || failedCount === 0}
              onClick={() => openClearDialog("failed")}
            >
              <Trash2 className="w-4 h-4 mr-1.5" />
              Fehlgeschlagene leeren
            </Button>
          )}
          {onClearAll && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-destructive"
              disabled={!writesEnabled || busyGlobal || totalCount === 0}
              onClick={() => openClearDialog("all")}
            >
              <Trash2 className="w-4 h-4 mr-1.5" />
              Alle leeren
            </Button>
          )}
        </div>
      </div>

      {isLoading && !isFresh ? (
        <p className="text-muted-foreground text-center py-8">Laden...</p>
      ) : !hasReadError && history.length === 0 ? (
        <p className="text-muted-foreground text-center py-8">Keine Downloads in der History</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Kategorie</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Abgeschlossen</TableHead>
                <TableHead>Größe</TableHead>
                <TableHead className="w-24">Aktionen</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {history.map((item) => (
                <TableRow key={item.nzo_id}>
                  <TableCell className="font-medium max-w-sm">
                    <span className="truncate block" title={item.name}>
                      {item.name}
                    </span>
                    {item.storage && (
                      <span
                        className="block truncate font-mono text-[11px] text-muted-foreground"
                        title={item.storage}
                      >
                        {item.storage}
                      </span>
                    )}
                    {item.fail_message && (
                      <span className="text-xs text-destructive block">
                        Fehler gemeldet – geschlossene Diagnose lesen.
                      </span>
                    )}
                    <JobDiagnosis id={item.nzo_id} />
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className="text-xs font-normal">
                      {item.category || "default"}
                    </Badge>
                  </TableCell>
                  <TableCell>{getStatusBadge(item.status)}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {new Date(item.completed * 1000).toLocaleDateString("de-DE", {
                      day: "2-digit",
                      month: "2-digit",
                      year: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </TableCell>
                  <TableCell className="whitespace-nowrap">{formatSize(item.bytes)}</TableCell>
                  <TableCell>
                    <div className="flex gap-1">
                      {item.status.toLowerCase() === "failed" && (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Download ${item.name} erneut versuchen`}
                          onClick={() => onRetryItem(item.nzo_id)}
                          title="Erneut versuchen"
                          disabled={!writesEnabled || busyGlobal || pendingIds.has(item.nzo_id)}
                        >
                          <RotateCcw className="w-4 h-4" />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Eintrag ${item.name} löschen`}
                        onClick={() => {
                          setDeleteFilesOnItem(false);
                          setPendingDeleteItem(item);
                        }}
                        title="Löschen"
                        disabled={!writesEnabled || busyGlobal || pendingIds.has(item.nzo_id)}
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

      <AlertDialog
        open={clearScope !== null}
        onOpenChange={(open) => {
          if (!open) {
            setClearScope(null);
            setDeleteFilesOnClear(false);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{clearDialogCopy.title}</AlertDialogTitle>
            <AlertDialogDescription>{clearDialogCopy.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <div className="rounded-md border p-3 space-y-1.5">
            <label
              htmlFor="clear-completed-del-files"
              className="flex items-center gap-2 text-sm font-medium cursor-pointer"
            >
              <input
                id="clear-completed-del-files"
                type="checkbox"
                className="h-4 w-4 rounded border"
                checked={deleteFilesOnClear}
                onChange={(event) => setDeleteFilesOnClear(event.target.checked)}
              />
              Dateien auf Datenträger mitlöschen
            </label>
            <p className="text-xs text-muted-foreground">
              {deleteFilesOnClear
                ? "Achtung: Zugehörige fertige Dateien im Download-Ordner werden mitentfernt (von anderen Jobs geteilte Dateien bleiben geschützt)."
                : "Standardmäßig bleiben heruntergeladene Dateien auf dem Datenträger erhalten."}
            </p>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const scope = clearScope;
                const delFiles = deleteFilesOnClear;
                setClearScope(null);
                setDeleteFilesOnClear(false);
                if (scope === "failed") onClearFailed?.(delFiles);
                else if (scope === "all") onClearAll?.(delFiles);
                else onClearCompleted(delFiles);
              }}
            >
              {clearDialogCopy.confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={pendingDeleteItem !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDeleteItem(null);
            setDeleteFilesOnItem(false);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Eintrag aus History löschen?</AlertDialogTitle>
            <AlertDialogDescription>
              Der History-Eintrag „{pendingDeleteItem?.name}“ wird aus der Datenbank entfernt.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="rounded-md border p-3 space-y-1.5">
            <label
              htmlFor="delete-history-item-files"
              className="flex items-center gap-2 text-sm font-medium cursor-pointer"
            >
              <input
                id="delete-history-item-files"
                type="checkbox"
                className="h-4 w-4 rounded border"
                checked={deleteFilesOnItem}
                onChange={(event) => setDeleteFilesOnItem(event.target.checked)}
              />
              Dateien auf Datenträger mitlöschen
            </label>
            <p className="text-xs text-muted-foreground">
              {deleteFilesOnItem
                ? "Achtung: Die zugehörige Datei im Download-Ordner wird unwiderruflich mitentfernt (von anderen Jobs geteilte Dateien bleiben geschützt)."
                : "Standardmäßig bleiben heruntergeladene Dateien auf dem Datenträger erhalten."}
            </p>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!pendingDeleteItem) return;
                const targetId = pendingDeleteItem.nzo_id;
                const delFiles = deleteFilesOnItem;
                setPendingDeleteItem(null);
                setDeleteFilesOnItem(false);
                onDeleteItem(targetId, delFiles);
              }}
            >
              Eintrag löschen
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
