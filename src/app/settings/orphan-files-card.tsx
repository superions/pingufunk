"use client";

import { useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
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
import { FolderSearch, Loader2, Trash2 } from "lucide-react";
import { formatSize } from "@/lib/formatters";

interface OrphanFileItem {
  scope: "complete" | "temp";
  relativePath: string;
  sizeBytes: number;
  modifiedAt: string;
}

interface OrphanScanResponse {
  items: OrphanFileItem[];
  totalBytes: number;
  truncated: boolean;
  scannedAt: string;
  writesEnabled: boolean;
}

function itemKey(item: Pick<OrphanFileItem, "scope" | "relativePath">): string {
  return `${item.scope}:${item.relativePath}`;
}

export function OrphanFilesCard() {
  const [scan, setScan] = useState<OrphanScanResponse | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [isScanning, setIsScanning] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const runScan = async (preserveNotice = false) => {
    setIsScanning(true);
    setError(null);
    if (!preserveNotice) setNotice(null);
    try {
      const res = await fetch("/api/system/orphans", { cache: "no-store" });
      const data = (await res.json().catch(() => null)) as
        (OrphanScanResponse & { error?: string }) | null;
      if (!res.ok || !data || !Array.isArray(data.items)) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      setScan(data);
      setSelected(new Set());
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : "Prüfung auf verwaiste Dateien fehlgeschlagen."
      );
    } finally {
      setIsScanning(false);
    }
  };

  const selectedItems = (scan?.items ?? []).filter((item) => selected.has(itemKey(item)));
  const selectedBytes = selectedItems.reduce((sum, item) => sum + item.sizeBytes, 0);

  const toggleAll = (checked: boolean) => {
    if (!scan) return;
    if (checked) {
      setSelected(new Set(scan.items.slice(0, 50).map(itemKey)));
    } else {
      setSelected(new Set());
    }
  };

  const toggleOne = (key: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) {
        if (next.size < 50) next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  };

  const handleConfirmDelete = async () => {
    if (selectedItems.length === 0) return;
    setConfirmOpen(false);
    setIsDeleting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/system/orphans", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: selectedItems.map(({ scope, relativePath }) => ({ scope, relativePath })),
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        status?: boolean;
        deleted?: number;
        skipped?: number;
        freedBytes?: number;
        error?: string;
      } | null;
      if (!res.ok || !data?.status) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      const deleted = data.deleted ?? 0;
      const skipped = data.skipped ?? 0;
      const freed = formatSize(data.freedBytes ?? 0);
      setNotice(
        skipped > 0
          ? `${deleted} Datei(en) gelöscht (${freed} freigegeben), ${skipped} übersprungen.`
          : `${deleted} Datei(en) gelöscht (${freed} freigegeben).`
      );
      await runScan(true);
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : "Verwaiste Dateien konnten nicht gelöscht werden."
      );
    } finally {
      setIsDeleting(false);
    }
  };

  const writesAllowed = scan ? scan.writesEnabled : true;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FolderSearch className="w-5 h-5" />
          Verwaiste Dateien
        </CardTitle>
        <CardDescription>
          Prüft Download- und Temp-Ordner rein lesend auf Dateien ohne Datenbank-Referenz. Dateien
          jünger als 10 Minuten, referenzierte Downloads und Symlinks werden automatisch geschützt.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => void runScan()}
            disabled={isScanning || isDeleting}
          >
            {isScanning ? (
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
            ) : (
              <FolderSearch className="w-4 h-4 mr-2" />
            )}
            Verwaiste Dateien prüfen
          </Button>
          {scan && scan.items.length > 0 && (
            <Button
              type="button"
              variant="destructive"
              disabled={!writesAllowed || selectedItems.length === 0 || isDeleting}
              onClick={() => setConfirmOpen(true)}
            >
              {isDeleting ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : (
                <Trash2 className="w-4 h-4 mr-2" />
              )}
              Ausgewählte löschen ({selectedItems.length})
            </Button>
          )}
        </div>

        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {notice && (
          <output className="block text-sm text-emerald-600 dark:text-emerald-400">{notice}</output>
        )}

        {scan && (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Geprüft:{" "}
              {new Date(scan.scannedAt).toLocaleString("de-DE", {
                day: "2-digit",
                month: "2-digit",
                year: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })}{" "}
              · {scan.items.length} verwaiste Datei(en) · {formatSize(scan.totalBytes)} gesamt
              {scan.truncated ? " (Anzeige auf 500 Einträge begrenzt)" : ""}
              {!writesAllowed ? " · Wartungsmodus: Löschen deaktiviert" : ""}
            </p>

            {scan.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">Keine verwaisten Dateien gefunden.</p>
            ) : (
              <div className="overflow-x-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10">
                        <input
                          type="checkbox"
                          aria-label="Alle sichtbaren Dateien auswählen (max. 50)"
                          checked={
                            scan.items.length > 0 &&
                            selected.size === Math.min(scan.items.length, 50)
                          }
                          onChange={(event) => toggleAll(event.target.checked)}
                          disabled={!writesAllowed || isDeleting}
                        />
                      </TableHead>
                      <TableHead className="w-24">Bereich</TableHead>
                      <TableHead>Relativer Pfad</TableHead>
                      <TableHead className="w-28">Größe</TableHead>
                      <TableHead className="w-40">Geändert</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {scan.items.map((item) => {
                      const key = itemKey(item);
                      const checked = selected.has(key);
                      return (
                        <TableRow key={key}>
                          <TableCell>
                            <input
                              type="checkbox"
                              aria-label={`Auswählen: ${item.relativePath}`}
                              checked={checked}
                              onChange={(event) => toggleOne(key, event.target.checked)}
                              disabled={
                                !writesAllowed || isDeleting || (!checked && selected.size >= 50)
                              }
                            />
                          </TableCell>
                          <TableCell>
                            <Badge variant={item.scope === "temp" ? "secondary" : "outline"}>
                              {item.scope === "temp" ? "Temp" : "Fertig"}
                            </Badge>
                          </TableCell>
                          <TableCell className="font-mono text-xs break-all">
                            {item.relativePath}
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-xs">
                            {formatSize(item.sizeBytes)}
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                            {new Date(item.modifiedAt).toLocaleString("de-DE", {
                              day: "2-digit",
                              month: "2-digit",
                              year: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        )}

        <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Verwaiste Dateien dauerhaft löschen?</AlertDialogTitle>
              <AlertDialogDescription>
                {selectedItems.length} ausgewählte Datei(en) ({formatSize(selectedBytes)}) werden
                nach erneuter Datenbank- und Altersprüfung dauerhaft vom Datenträger entfernt. Leere
                Job-Ordner werden anschließend aufgeräumt.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Abbrechen</AlertDialogCancel>
              <AlertDialogAction onClick={() => void handleConfirmDelete()}>
                Dateien löschen
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  );
}
