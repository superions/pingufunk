"use client";

import { useRef, useState } from "react";
import { Download, Upload, CheckCircle2, Loader2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button, buttonVariants } from "@/components/ui/button";
import { useSettings } from "@/contexts/settings-context";
import { apiFetch } from "@/lib/api-client";
import type { ConfigBackupDiff } from "@/lib/config-backup";

export function ConfigBackupCard() {
  const { refreshSettings } = useSettings();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [rawBackup, setRawBackup] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [preview, setPreview] = useState<ConfigBackupDiff | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const resetFileInput = () => {
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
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
    if (!rawBackup) return;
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
        <CardTitle>Konfigurations-Backup (Export &amp; Import)</CardTitle>
        <CardDescription>
          Exportiert ausschließlich nicht-geheime Einstellungen, benutzerdefinierte Rulesets und
          YouTube-Zuordnungen (Schema <code>pingufunk_config_v1</code>). API-Keys, Passwörter,
          Proxy-Zugangsdaten und Datenbank-URLs werden niemals exportiert.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <a
            href="/api/settings/export"
            download="pingufunk-config-v1.json"
            className={buttonVariants({ variant: "outline" })}
          >
            <Download className="w-4 h-4 mr-2" />
            Konfiguration exportieren (JSON)
          </a>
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
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        {success && (
          <output className="flex items-center gap-2 text-sm text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {success}
          </output>
        )}

        {preview && (
          <div className="rounded-lg border p-4 space-y-3 bg-muted/30">
            <div className="text-sm font-medium">
              Dry-Run-Vorschau für <code>{fileName}</code>
            </div>
            <ul className="text-xs text-muted-foreground space-y-1">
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
              <Button type="button" size="sm" disabled={busy} onClick={() => void applyImport()}>
                {busy ? (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                ) : (
                  <Upload className="w-4 h-4 mr-2" />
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
      </CardContent>
    </Card>
  );
}
