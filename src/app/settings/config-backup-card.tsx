"use client";

import { useRef, useState } from "react";
import { Download, Upload, CheckCircle2, Loader2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { useSettings, type PingufunkApiKeyStatus } from "@/contexts/settings-context";
import { apiFetch } from "@/lib/api-client";
import type { ConfigBackupDiff, ConfigBackupImportMode } from "@/lib/config-backup";
import type { CredentialSettingKey } from "@/lib/settings-redaction";

interface SecretCheckItem {
  label: string;
  envVar: string;
  state: "missing" | "invalid";
}

function collectPendingSecrets(params: {
  settings: ReturnType<typeof useSettings>["settings"];
  invalidCredentials?: readonly CredentialSettingKey[];
  arrCredentials?: ReturnType<typeof useSettings>["arrCredentials"];
  pingufunkApiKeyStatus?: PingufunkApiKeyStatus;
  uiAuthStatus?: PingufunkApiKeyStatus;
  webhookStatus?: PingufunkApiKeyStatus;
}): SecretCheckItem[] {
  const {
    settings,
    invalidCredentials = [],
    arrCredentials,
    pingufunkApiKeyStatus,
    uiAuthStatus,
    webhookStatus,
  } = params;
  const items: SecretCheckItem[] = [];
  const checkStatus = (label: string, envVar: string, status?: PingufunkApiKeyStatus) => {
    if (status === "missing" || status === "invalid") {
      items.push({ label, envVar, state: status });
    }
  };
  const checkMasked = (label: string, envVar: string, present: boolean, invalid: boolean) => {
    if (invalid) items.push({ label, envVar, state: "invalid" });
    else if (!present) items.push({ label, envVar, state: "missing" });
  };

  if (settings) {
    checkMasked(
      "TVDB API-Key",
      "PINGUFUNK_TVDB_KEY_FILE",
      Boolean(settings["api.tvdb.key"]),
      invalidCredentials.includes("api.tvdb.key") || invalidCredentials.includes("api.tvdb.pin")
    );
    checkMasked(
      "TMDB Read Access Token",
      "PINGUFUNK_TMDB_READ_TOKEN_FILE",
      Boolean(settings["api.tmdb.key"]),
      invalidCredentials.includes("api.tmdb.key")
    );
    checkMasked(
      "SRG-SSR OAuth (SRF)",
      "PINGUFUNK_SRGSSR_CONSUMER_KEY_FILE / _SECRET_FILE",
      Boolean(settings["api.srgssr.consumerKey"] && settings["api.srgssr.consumerSecret"]),
      invalidCredentials.includes("api.srgssr.consumerKey") ||
        invalidCredentials.includes("api.srgssr.consumerSecret")
    );
    checkMasked(
      "Streaming-Proxy",
      "PINGUFUNK_STREAMING_PROXY_URL_FILE / _PROXY_ORF_URL_FILE / _PROXY_SRF_URL_FILE",
      Boolean(
        settings["download.proxyUrl"] ||
        settings["download.proxyUrl.orf"] ||
        settings["download.proxyUrl.srf"]
      ),
      invalidCredentials.includes("download.proxyUrl") ||
        invalidCredentials.includes("download.proxyUrl.orf") ||
        invalidCredentials.includes("download.proxyUrl.srf")
    );
  }
  checkStatus("Pingufunk API-Key", "PINGUFUNK_API_KEY_FILE", pingufunkApiKeyStatus);
  checkStatus("Web-UI-Passwort", "PINGUFUNK_UI_PASSWORD_FILE", uiAuthStatus);
  checkStatus("Sonarr API-Key", "PINGUFUNK_SONARR_API_KEY_FILE", arrCredentials?.sonarr);
  checkStatus("Radarr API-Key", "PINGUFUNK_RADARR_API_KEY_FILE", arrCredentials?.radarr);
  checkStatus("Webhook-URL", "PINGUFUNK_WEBHOOK_URL_FILE", webhookStatus);
  return items;
}

export function ConfigBackupCard({ onRestored }: { onRestored?: () => Promise<void> | void }) {
  const {
    settings,
    invalidCredentials,
    arrCredentials,
    pingufunkApiKeyStatus,
    uiAuthStatus,
    webhookStatus,
    refreshSettings,
  } = useSettings();
  const pendingSecrets = collectPendingSecrets({
    settings,
    invalidCredentials,
    arrCredentials,
    pingufunkApiKeyStatus,
    uiAuthStatus,
    webhookStatus,
  });
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const importModeRef = useRef<ConfigBackupImportMode>("merge");
  const dryRunSeqRef = useRef(0);
  const [importMode, setImportMode] = useState<ConfigBackupImportMode>("merge");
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

  const runDryRun = async (
    text: string,
    name: string,
    mode: ConfigBackupImportMode,
    options?: { keepSelectionOnError?: boolean }
  ) => {
    const seq = ++dryRunSeqRef.current;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const data = await apiFetch<{
        ok?: boolean;
        diff?: ConfigBackupDiff;
        error?: string;
      }>(`/api/settings/import?dryRun=1&mode=${mode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: text,
      });
      if (seq !== dryRunSeqRef.current) return;
      if (!data?.ok || !data.diff) {
        throw new Error(data?.error || "Dry-Run fehlgeschlagen.");
      }
      setRawBackup(text);
      setFileName(name);
      setPreview({ ...data.diff, mode: data.diff.mode ?? mode });
    } catch (err) {
      if (seq !== dryRunSeqRef.current) return;
      setPreview(null);
      if (!options?.keepSelectionOnError) {
        setRawBackup(null);
        setFileName(null);
      }
      setError(err instanceof Error ? err.message : "Backup-Datei konnte nicht geprüft werden.");
    } finally {
      if (seq === dryRunSeqRef.current) {
        resetFileInput();
        setBusy(false);
      }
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
      await runDryRun(text, file.name, importModeRef.current);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Backup-Datei konnte nicht gelesen werden.");
      resetFileInput();
      setBusy(false);
    }
  };

  const handleModeChange = (nextMode: ConfigBackupImportMode) => {
    importModeRef.current = nextMode;
    setImportMode(nextMode);
    if (rawBackup && fileName) {
      void runDryRun(rawBackup, fileName, nextMode, { keepSelectionOnError: true });
    }
  };

  const applyImport = async () => {
    if (!rawBackup || !preview || (preview.mode ?? importMode) !== importMode) return;
    const commitMode = preview.mode ?? importMode;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const data = await apiFetch<{
        ok?: boolean;
        diff?: ConfigBackupDiff;
        error?: string;
      }>(`/api/settings/import?mode=${commitMode}`, {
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
      if (onRestored) {
        await onRestored();
      } else {
        await refreshSettings();
      }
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
          <label htmlFor="config-backup-mode" className="inline-flex items-center gap-2 text-xs">
            <span className="text-muted-foreground whitespace-nowrap">Import-Modus:</span>
            <select
              id="config-backup-mode"
              value={importMode}
              disabled={busy}
              onChange={(event) =>
                handleModeChange(event.target.value === "replace" ? "replace" : "merge")
              }
              className="rounded-md border border-input bg-background px-2.5 py-1.5 text-xs"
            >
              <option value="merge">Zusammenführen (merge)</option>
              <option value="replace">Vollständig ersetzen (replace)</option>
            </select>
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
              Dry-Run-Vorschau für <code>{fileName}</code> (Modus:{" "}
              <code>{preview.mode ?? importMode}</code>)
            </div>
            <ul className="text-xs text-muted-foreground space-y-1">
              <li>
                Einstellungen: <strong>{preview.settingsChanged.length}</strong> geändert,{" "}
                {preview.settingsUnchanged} unverändert
                {(preview.settingsReset?.length ?? 0) > 0 && (
                  <>
                    ,{" "}
                    <strong className="text-amber-600 dark:text-amber-400">
                      {preview.settingsReset.length}
                    </strong>{" "}
                    auf Standard zurückgesetzt
                  </>
                )}
              </li>
              <li>
                Rulesets: <strong>{preview.rulesetsAdded}</strong> neu,{" "}
                <strong>{preview.rulesetsUpdated}</strong> aktualisiert, {preview.rulesetsUnchanged}{" "}
                unverändert
                {(preview.rulesetsDeleted ?? 0) > 0 && (
                  <>
                    , <strong className="text-destructive">{preview.rulesetsDeleted}</strong>{" "}
                    entfernt
                  </>
                )}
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
                disabled={busy || (preview.mode ?? importMode) !== importMode}
                onClick={() => void applyImport()}
              >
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
                    <Badge variant={item.state === "invalid" ? "destructive" : "outline"}>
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
