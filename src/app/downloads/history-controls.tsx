"use client";

import { useState } from "react";
import { RotateCcw, Trash2, X } from "lucide-react";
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
}) {
  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [deleteFilesOnClear, setDeleteFilesOnClear] = useState(false);
  const [pendingDeleteItem, setPendingDeleteItem] = useState<HistorySlot | null>(null);
  const [deleteFilesOnItem, setDeleteFilesOnItem] = useState(false);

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
            onClick={() => {
              setDeleteFilesOnClear(false);
              setClearDialogOpen(true);
            }}
          >
            <Trash2 className="w-4 h-4 mr-1.5" />
            Abgeschlossene leeren
          </Button>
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
                          aria-label={`Download ${item.name} erneut versuchen`}
                          onClick={() => onRetryItem(item.nzo_id)}
                          title="Erneut versuchen"
                          disabled={!writesEnabled || pendingIds.has(item.nzo_id)}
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

      <AlertDialog
        open={clearDialogOpen}
        onOpenChange={(open) => {
          setClearDialogOpen(open);
          if (!open) setDeleteFilesOnClear(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Abgeschlossene Downloads leeren?</AlertDialogTitle>
            <AlertDialogDescription>
              Es werden alle abgeschlossenen Einträge ({completedCount}) aus der Download-History
              entfernt. Fehlgeschlagene Einträge und aktive Queue-Aufträge bleiben unberührt.
            </AlertDialogDescription>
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
                const delFiles = deleteFilesOnClear;
                setClearDialogOpen(false);
                setDeleteFilesOnClear(false);
                onClearCompleted(delFiles);
              }}
            >
              Abgeschlossene leeren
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
