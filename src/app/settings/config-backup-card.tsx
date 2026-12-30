"use client";

import { useRef, useState } from "react";
import { Download, Upload, CheckCircle2, Loader2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { useSettings, type PingufunkApiKeyStatus } from "@/contexts/settings-context";
import { apiFetch } from "@/lib/api-client";
import type { ConfigBackupDiff } from "@/lib/config-backup";

interface SecretCheckItem {
  label: string;
  envVar: string;
  state: "missing" | "invalid";
}

function collectPendingSecrets(params: {
  settings: ReturnType<typeof useSettings>["settings"];
  arrCredentials?: ReturnType<typeof useSettings>["arrCredentials"];
  pingufunkApiKeyStatus?: PingufunkApiKeyStatus;
  uiAuthStatus?: PingufunkApiKeyStatus;
  forwardAuthStatus?: PingufunkApiKeyStatus;
  webhookStatus?: PingufunkApiKeyStatus;
  secretStatuses?: Partial<Record<string, PingufunkApiKeyStatus>>;
}): SecretCheckItem[] {
  const {
    settings,
    arrCredentials,
    pingufunkApiKeyStatus,
    uiAuthStatus,
    forwardAuthStatus,
    webhookStatus,
    secretStatuses,
  } = params;
  const items: SecretCheckItem[] = [];
  const checkStatus = (label: string, envVar: string, status?: PingufunkApiKeyStatus) => {
    if (status === "missing" || status === "invalid") {
      items.push({ label, envVar, state: status });
    }
  };
  const checkCredential = (
    label: string,
    envVar: string,
    envKeys: readonly string[],
    fallbackPresent: boolean
  ) => {
    const statuses = envKeys
      .map((key) => secretStatuses?.[key])
      .filter((s): s is PingufunkApiKeyStatus => Boolean(s && s !== "unknown"));
    if (statuses.includes("invalid")) {
      items.push({ label, envVar, state: "invalid" });
      return;
    }
    if (statuses.length === envKeys.length) {
      if (statuses.some((s) => s !== "present")) {
        items.push({ label, envVar, state: "missing" });
      }
      return;
    }
    if (!fallbackPresent) items.push({ label, envVar, state: "missing" });
  };

  if (settings) {
    checkCredential(
      "TVDB API-Key",
      "PINGUFUNK_TVDB_KEY_FILE",
      ["PINGUFUNK_TVDB_KEY"],
      Boolean(settings["api.tvdb.key"])
    );
    checkCredential(
      "TMDB Read Access Token",
      "PINGUFUNK_TMDB_READ_TOKEN_FILE",
      ["PINGUFUNK_TMDB_READ_TOKEN"],
      Boolean(settings["api.tmdb.key"])
    );
    checkCredential(
      "SRG-SSR OAuth (SRF)",
      "PINGUFUNK_SRGSSR_CONSUMER_KEY_FILE / _SECRET_FILE",
      ["PINGUFUNK_SRGSSR_CONSUMER_KEY", "PINGUFUNK_SRGSSR_CONSUMER_SECRET"],
      Boolean(settings["api.srgssr.consumerKey"] && settings["api.srgssr.consumerSecret"])
    );
    checkCredential(
      "Streaming-Proxy",
      "PINGUFUNK_STREAMING_PROXY_URL_FILE",
      ["PINGUFUNK_STREAMING_PROXY_URL"],
      Boolean(settings["download.proxyUrl"])
    );
  }
  checkStatus("Pingufunk API-Key", "PINGUFUNK_API_KEY_FILE", pingufunkApiKeyStatus);
  checkStatus("Web-UI-Passwort", "PINGUFUNK_UI_PASSWORD_FILE", uiAuthStatus);
  checkStatus("Forward-Auth-Proxy-Secret", "PINGUFUNK_FORWARD_AUTH_SECRET_FILE", forwardAuthStatus);
  checkStatus("Sonarr API-Key", "PINGUFUNK_SONARR_API_KEY_FILE", arrCredentials?.sonarr);
  checkStatus("Radarr API-Key", "PINGUFUNK_RADARR_API_KEY_FILE", arrCredentials?.radarr);
  checkStatus("Webhook-URL", "PINGUFUNK_WEBHOOK_URL_FILE", webhookStatus);
  return items;
}

export function ConfigBackupCard() {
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
  const pendingSecrets = collectPendingSecrets({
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
