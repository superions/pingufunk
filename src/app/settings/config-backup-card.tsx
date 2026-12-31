"use client";

import { useRef, useState } from "react";
import { CheckCircle2, Database, Download, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { useToast } from "@/components/shared/toast-provider";
import { useWritesEnabled } from "@/contexts/live-events-context";
import { useSettings } from "@/contexts/settings-context";
import { apiFetch } from "@/lib/api-client";
import type { ConfigBackupDiff, ConfigBackupImportMode } from "@/lib/config-backup";
import { collectPendingBackupSecrets } from "@/lib/secret-catalog";
import { ConfigBackupPreview } from "./config-backup-preview";

interface ConfigBackupCardProps {
  databaseProvider?: "sqlite" | "postgresql";
}

function extractFileNameFromDisposition(header: string | null, fallback: string): string {
  const candidate = header?.match(/filename="([^"]+)"/i)?.[1]?.trim();
  return candidate && /^[A-Za-z0-9._-]+$/.test(candidate) ? candidate : fallback;
}

function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function ConfigBackupCard({ databaseProvider }: ConfigBackupCardProps = {}) {
  const writesEnabled = useWritesEnabled();
  const { pushToast } = useToast();
  const settingsContext = useSettings();
  const pendingSecrets = collectPendingBackupSecrets(settingsContext);
  const { refreshSettings } = settingsContext;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [importMode, setImportMode] = useState<ConfigBackupImportMode>("merge");
  const [rawBackup, setRawBackup] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [preview, setPreview] = useState<ConfigBackupDiff | null>(null);
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [downloadingDb, setDownloadingDb] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const isPostgres = databaseProvider === "postgresql";
  const resetFileInput = () => {
    if (fileInputRef.current) fileInputRef.current.value = "";
  };
  const clearDraft = () => {
    setPreview(null);
    setRawBackup(null);
    setFileName(null);
    setConfirmReplaceOpen(false);
  };

  const downloadBackupEndpoint = async (params: {
    url: string;
    fallbackName: string;
    mimeType?: string;
    errorTitle: string;
    defaultError: string;
    successTitle: string;
    successDescription: (name: string) => string;
    setLoading: (value: boolean) => void;
  }) => {
    params.setLoading(true);
    setError(null);
    try {
      const response = await fetch(params.url, { cache: "no-store" });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error || `${params.defaultError} (HTTP ${response.status}).`);
      }
      const blob = params.mimeType
        ? new Blob([await response.text()], { type: params.mimeType })
        : await response.blob();
      const targetName = extractFileNameFromDisposition(
        response.headers.get("content-disposition"),
        params.fallbackName
      );
      triggerBlobDownload(blob, targetName);
      pushToast({
        title: params.successTitle,
        description: params.successDescription(targetName),
        variant: "success",
      });
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : params.defaultError;
      setError(msg);
      pushToast({ title: params.errorTitle, description: msg, variant: "error" });
    } finally {
      params.setLoading(false);
    }
  };

  const handleExport = () => {
    if (exporting) return;
    void downloadBackupEndpoint({
      url: "/api/settings/export",
      fallbackName: "pingufunk-config-v1.json",
      mimeType: "application/json",
      errorTitle: "Export fehlgeschlagen",
      defaultError: "Konfigurations-Export fehlgeschlagen",
      successTitle: "Konfiguration exportiert",
      successDescription: (name) => `${name} wurde heruntergeladen.`,
      setLoading: setExporting,
    });
  };

  const handleSqliteBackup = () => {
    if (downloadingDb || isPostgres) return;
    void downloadBackupEndpoint({
      url: "/api/system/backup",
      fallbackName: "pingufunk-backup.sqlite",
      errorTitle: "Datenbank-Backup fehlgeschlagen",
      defaultError: "Datenbank-Backup fehlgeschlagen",
      successTitle: "SQLite-Backup heruntergeladen",
      successDescription: (name) => `${name} wurde konsistent gesichert.`,
      setLoading: setDownloadingDb,
    });
  };

  const runDryRunPreview = async (
    text: string,
    selectedFileName: string,
    mode: ConfigBackupImportMode
  ) => {
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const data = await apiFetch<{ ok?: boolean; diff?: ConfigBackupDiff; error?: string }>(
        `/api/settings/import?dryRun=1&mode=${mode}`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: text }
      );
      if (!data?.ok || !data.diff) throw new Error(data?.error || "Dry-Run fehlgeschlagen.");
      setRawBackup(text);
      setFileName(selectedFileName);
      setPreview(data.diff);
    } catch (err) {
      clearDraft();
      setError(err instanceof Error ? err.message : "Backup-Datei konnte nicht geprüft werden.");
    } finally {
      resetFileInput();
      setBusy(false);
    }
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    setError(null);
    setSuccess(null);
    clearDraft();
    if (!file) return;
    await runDryRunPreview(await file.text(), file.name, importMode);
  };

  const handleModeChange = (nextMode: ConfigBackupImportMode) => {
    setImportMode(nextMode);
    setConfirmReplaceOpen(false);
    if (rawBackup && fileName) void runDryRunPreview(rawBackup, fileName, nextMode);
  };

  const executeImport = async () => {
    if (!rawBackup || !writesEnabled) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    setConfirmReplaceOpen(false);
    try {
      const data = await apiFetch<{ ok?: boolean; diff?: ConfigBackupDiff; error?: string }>(
        `/api/settings/import?mode=${importMode}`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: rawBackup }
      );
      if (!data?.ok) throw new Error(data?.error || "Import fehlgeschlagen.");
      const isReplace = importMode === "replace";
      setSuccess(
        isReplace
          ? "Konfiguration im Ersetzen-Modus atomar importiert und aktiviert."
          : "Konfiguration atomar importiert und aktiviert."
      );
      pushToast({
        title: "Konfiguration importiert",
        description: isReplace
          ? "Alle Änderungen inkl. bereinigter Einträge wurden atomar übernommen."
          : "Alle Änderungen wurden atomar übernommen.",
        variant: "success",
      });
      clearDraft();
      resetFileInput();
      await refreshSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Konfigurations-Import fehlgeschlagen.");
    } finally {
      resetFileInput();
      setBusy(false);
    }
  };

  const handleApplyClick = () => {
    if (!rawBackup || !writesEnabled) return;
    if (importMode === "replace") setConfirmReplaceOpen(true);
    else void executeImport();
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">Konfigurations- &amp; Datenbank-Backup</CardTitle>
        <CardDescription>
          JSON-Export enthält ausschließlich nicht-geheime Einstellungen, benutzerdefinierte
          Rulesets und YouTube-Zuordnungen (<code>pingufunk_config_v1</code>). API-Keys, Passwörter,
          Proxy-Zugangsdaten und Datenbank-URLs werden niemals exportiert.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" disabled={exporting} onClick={handleExport}>
            {exporting ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            Konfiguration exportieren (JSON)
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={downloadingDb || isPostgres}
            title={
              isPostgres
                ? "Online-SQLite-Backups sind unter PostgreSQL nicht verfügbar (pg_dump verwenden)."
                : "Transaktionssicheres Online-Backup von rundfunkarr.db (ohne catalogue.sqlite)"
            }
            onClick={handleSqliteBackup}
          >
            {downloadingDb ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Database className="w-4 h-4" />
            )}
            Datenbank-Backup (.sqlite)
          </Button>
        </div>

        {isPostgres && (
          <p className="text-xs text-muted-foreground">
            PostgreSQL aktiv: Online-SQLite-Downloads sind deaktiviert — bitte <code>pg_dump</code>{" "}
            verwenden (siehe <code>docs/operations/database.md</code>).
          </p>
        )}

        <div className="flex flex-wrap items-center gap-3 pt-1 border-t">
          <label htmlFor="config-import-mode" className="text-xs font-medium text-muted-foreground">
            Import-Modus:
          </label>
          <Select
            id="config-import-mode"
            value={importMode}
            disabled={busy}
            onChange={(event) => handleModeChange(event.target.value as ConfigBackupImportMode)}
            className="w-auto min-w-[260px]"
          >
            <option value="merge">Zusammenführen (merge) — Standard</option>
            <option value="replace">Ersetzen (replace) — Abweichendes löschen</option>
          </Select>
          <label className="inline-flex items-center gap-2 text-sm">
            <span className="sr-only">Backup-JSON-Datei auswählen</span>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              disabled={busy}
              onChange={(event) => void handleFileChange(event)}
              className="text-xs file:mr-3 file:rounded-md file:border file:border-input file:bg-background file:px-3 file:py-1.5 file:text-xs file:font-medium hover:file:bg-accent"
            />
          </label>
        </div>

        {error && (
          <p role="alert" className="text-sm text-status-error">
            {error}
          </p>
        )}

        {success && (
          <output className="flex items-center gap-2 text-sm text-status-success">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {success}
          </output>
        )}

        <ConfigBackupPreview
          fileName={fileName}
          mode={importMode}
          preview={preview}
          success={success}
          pendingSecrets={pendingSecrets}
          busy={busy}
          writesEnabled={writesEnabled}
          confirmReplaceOpen={confirmReplaceOpen}
          onConfirmReplaceOpenChange={setConfirmReplaceOpen}
          onApplyClick={handleApplyClick}
          onConfirmReplace={() => void executeImport()}
          onCancel={() => {
            clearDraft();
            resetFileInput();
          }}
        />
      </CardContent>
    </Card>
  );
}
