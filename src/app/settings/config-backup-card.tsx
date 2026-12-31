"use client";

import { useRef, useState } from "react";
import { CheckCircle2, Download, Loader2, Upload } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/components/shared/toast-provider";
import { useWritesEnabled } from "@/contexts/live-events-context";
import { useSettings } from "@/contexts/settings-context";
import { apiFetch } from "@/lib/api-client";
import type { ConfigBackupDiff } from "@/lib/config-backup";
import { collectPendingBackupSecrets } from "@/lib/secret-catalog";

export function ConfigBackupCard() {
  const writesEnabled = useWritesEnabled();
  const { pushToast } = useToast();
  const {
    settings,
    arrCredentials,
    pingufunkApiKeyStatus,
    uiAuthStatus,
    forwardAuthStatus,
    webhookStatus,
    secretStatuses,
    refreshSettings,
  } = useSettings();
  const pendingSecrets = collectPendingBackupSecrets({
    settings,
    arrCredentials,
    pingufunkApiKeyStatus,
    uiAuthStatus,
    forwardAuthStatus,
    webhookStatus,
    secretStatuses,
  });
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [rawBackup, setRawBackup] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [preview, setPreview] = useState<ConfigBackupDiff | null>(null);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const resetFileInput = () => {
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    setError(null);
    try {
      const response = await fetch("/api/settings/export", { cache: "no-store" });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error || `Export fehlgeschlagen (HTTP ${response.status}).`);
      }
      const text = await response.text();
      const blob = new Blob([text], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "pingufunk-config-v1.json";
      anchor.click();
      URL.revokeObjectURL(url);
      pushToast({
        title: "Konfiguration exportiert",
        description: "pingufunk-config-v1.json wurde heruntergeladen.",
        variant: "success",
      });
    } catch (err) {
      const msg =
        err instanceof Error && err.message ? err.message : "Konfigurations-Export fehlgeschlagen.";
      setError(msg);
      pushToast({ title: "Export fehlgeschlagen", description: msg, variant: "error" });
    } finally {
      setExporting(false);
    }
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    setError(null);
    setSuccess(null);
    setPreview(null);
    setRawBackup(null);
    setFileName(null);
    if (!file) return;

    setBusy(true);
    try {
      const text = await file.text();
      const data = await apiFetch<{
        ok?: boolean;
        diff?: ConfigBackupDiff;
        error?: string;
      }>("/api/settings/import?dryRun=1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: text,
      });
      if (!data?.ok || !data.diff) {
        throw new Error(data?.error || "Dry-Run fehlgeschlagen.");
      }
      setRawBackup(text);
      setFileName(file.name);
      setPreview(data.diff);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Backup-Datei konnte nicht geprüft werden.");
    } finally {
      resetFileInput();
      setBusy(false);
    }
  };

  const applyImport = async () => {
    if (!rawBackup || !writesEnabled) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const data = await apiFetch<{
        ok?: boolean;
        diff?: ConfigBackupDiff;
        error?: string;
      }>("/api/settings/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: rawBackup,
      });
      if (!data?.ok) {
        throw new Error(data?.error || "Import fehlgeschlagen.");
      }
      setSuccess("Konfiguration atomar importiert und aktiviert.");
      pushToast({
        title: "Konfiguration importiert",
        description: "Alle Änderungen wurden atomar übernommen.",
        variant: "success",
      });
      setPreview(null);
      setRawBackup(null);
      setFileName(null);
      resetFileInput();
      await refreshSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Konfigurations-Import fehlgeschlagen.");
    } finally {
      resetFileInput();
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">Konfigurations-Backup (Export &amp; Import)</CardTitle>
        <CardDescription>
          Exportiert ausschließlich nicht-geheime Einstellungen, benutzerdefinierte Rulesets und
          YouTube-Zuordnungen (Schema <code>pingufunk_config_v1</code>). API-Keys, Passwörter,
          Proxy-Zugangsdaten und Datenbank-URLs werden niemals exportiert.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            disabled={exporting}
            onClick={() => void handleExport()}
          >
            {exporting ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            Konfiguration exportieren (JSON)
          </Button>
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

        {preview && (
          <div className="rounded-lg border p-4 space-y-3 bg-muted/30">
            <div className="text-sm font-medium">
              Dry-Run-Vorschau für <code>{fileName}</code>
            </div>
            <ul className="text-xs text-muted-foreground space-y-1 tabular-nums">
              <li>
                Einstellungen: <strong>{preview.settingsChanged.length}</strong> geändert,{" "}
                {preview.settingsUnchanged} unverändert
              </li>
              <li>
                Rulesets: <strong>{preview.rulesetsAdded}</strong> neu,{" "}
                <strong>{preview.rulesetsUpdated}</strong> aktualisiert, {preview.rulesetsUnchanged}{" "}
                unverändert
              </li>
              <li>
                YouTube: {preview.youtubeChannels} Kanal/Kanäle, {preview.youtubeMappings}{" "}
                Zuordnung(en) ({preview.youtubeChanged ? "wird aktualisiert" : "unverändert"})
              </li>
            </ul>
            {preview.settingsChanged.length > 0 && (
              <div className="max-h-40 overflow-y-auto rounded border bg-background p-2 text-xs font-mono space-y-1">
                {preview.settingsChanged.map((change) => (
                  <div key={change.key}>
                    {change.key}: {change.before ?? "(default)"} → {change.after}
                  </div>
                ))}
              </div>
            )}
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                disabled={busy || !writesEnabled}
                title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
                onClick={() => void applyImport()}
              >
                {busy ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Upload className="w-4 h-4" />
                )}
                Import atomar anwenden
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setPreview(null);
                  setRawBackup(null);
                  setFileName(null);
                  resetFileInput();
                }}
              >
                Abbrechen
              </Button>
            </div>
          </div>
        )}

        {(preview || success) && (
          <div className="rounded-lg border p-4 space-y-2 bg-muted/20">
            <p className="text-sm font-medium">Serverseitige Secrets (nicht im Backup enthalten)</p>
            {pendingSecrets.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                Alle abgefragten serverseitigen Secrets sind derzeit konfiguriert.
              </p>
            ) : (
              <ul className="space-y-1.5 text-xs">
                {pendingSecrets.map((item) => (
                  <li
                    key={item.label}
                    className="flex flex-wrap items-center justify-between gap-2"
                  >
                    <span>
                      <strong>{item.label}</strong> (<code>{item.envVar}</code>)
                    </span>
                    <Badge
                      variant="outline"
                      className={
                        item.state === "invalid"
                          ? "border-status-error-border bg-status-error-surface text-status-error"
                          : undefined
                      }
                    >
                      {item.state === "invalid" ? "Fehlkonfiguriert" : "Nicht konfiguriert"}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
