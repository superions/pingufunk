"use client";

import { useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Bell, Loader2, Save, Send } from "lucide-react";
import type { PingufunkApiKeyStatus, useSettings } from "@/contexts/settings-context";
import type { useSettingsForm } from "./use-settings-form";
import { HistoryRetentionCard } from "./history-retention-card";

interface GeneralSettingsProps {
  form: ReturnType<typeof useSettingsForm>;
  settings: NonNullable<ReturnType<typeof useSettings>["settings"]>;
  webhookStatus: PingufunkApiKeyStatus;
}

export function GeneralSettingsCards({ form, settings, webhookStatus }: GeneralSettingsProps) {
  const { getFieldValue, setFieldValue, handleSave, isSaving } = form;
  const categoriesFormError = form.formError(["download.categories"]);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [webhookFeedback, setWebhookFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const handleTestWebhook = async () => {
    if (testingWebhook) return;
    setTestingWebhook(true);
    setWebhookFeedback(null);
    try {
      const res = await fetch("/api/notifications/test", { method: "POST" });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        message?: string;
        error?: string;
      } | null;
      setWebhookFeedback({
        ok: Boolean(res.ok && data?.ok),
        message: data?.message ?? data?.error ?? `HTTP ${res.status}`,
      });
    } catch {
      setWebhookFeedback({
        ok: false,
        message: "Test-Benachrichtigung konnte nicht gesendet werden.",
      });
    } finally {
      setTestingWebhook(false);
    }
  };

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Allgemeine Einstellungen</CardTitle>
          <CardDescription>Download-Pfad und Qualitätspräferenzen</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <label className="text-sm font-medium">Download-Pfad</label>
            <Input
              value={getFieldValue("download.path")}
              onChange={(e) => setFieldValue("download.path", e.target.value)}
              placeholder="/downloads"
              className="mt-1"
            />
            <p className="text-xs text-muted-foreground mt-1">
              Verzeichnis für heruntergeladene Dateien
            </p>
          </div>
          <div>
            <label className="text-sm font-medium">Bevorzugte Qualität</label>
            <select
              value={getFieldValue("download.quality")}
              onChange={(e) => setFieldValue("download.quality", e.target.value)}
              className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            >
              <option value="all">Alle Qualitäten</option>
              <option value="best">Nur beste verfügbare</option>
              <option value="1080p">Nur 1080p (Full HD)</option>
              <option value="720p">Nur 720p (HD)</option>
              <option value="480p">Nur 480p (SD)</option>
            </select>
            <p className="text-xs text-muted-foreground mt-1">
              Welche Qualitäten sollen im Newznab-Feed angezeigt werden?
            </p>
          </div>
          <label className="flex items-center justify-between gap-4 rounded-md border border-input p-3">
            <span>
              <span className="block text-sm font-medium">MP4 in MKV konvertieren</span>
              <span className="block text-xs text-muted-foreground mt-1">
                Deaktivieren, wenn ein externes Tool wie Tdarr die Medienverarbeitung übernimmt.
                Heruntergeladene MP4-Dateien bleiben dann unverändert.
              </span>
            </span>
            <input
              type="checkbox"
              checked={getFieldValue("download.convertToMkv") !== "false"}
              onChange={(e) => setFieldValue("download.convertToMkv", String(e.target.checked))}
              className="h-4 w-4 shrink-0 accent-primary"
            />
          </label>
          <label
            htmlFor="download-include-subtitles"
            className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
          >
            <span>
              <span className="block text-sm font-medium">
                Untertitel herunterladen und einbetten
              </span>
              <span className="block text-xs text-muted-foreground mt-1">
                Lädt verfügbare Mediathek-Untertitel (TTML/VTT → SRT) herunter und muxt sie
                verlustfrei in MKV bzw. legt sie bei MP4 als Sidecar-<code>.srt</code> ab.
              </span>
            </span>
            <input
              id="download-include-subtitles"
              type="checkbox"
              checked={getFieldValue("download.includeSubtitles") !== "false"}
              onChange={(e) => setFieldValue("download.includeSubtitles", String(e.target.checked))}
              className="h-4 w-4 shrink-0 accent-primary"
            />
          </label>
          <label
            htmlFor="download-include-original-audio"
            className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
          >
            <span>
              <span className="block text-sm font-medium">
                Originalton als zweite Tonspur beibehalten
              </span>
              <span className="block text-xs text-muted-foreground mt-1">
                ARTE &amp; ZDF/3sat (nur bei mehrspurigen HLS-Streams mit MKV): behält neben Deutsch
                (Standard) eine verifizierte Originaltonspur bei — niemals Audiodeskription.
              </span>
            </span>
            <input
              id="download-include-original-audio"
              type="checkbox"
              checked={getFieldValue("download.includeOriginalAudio") === "true"}
              onChange={(e) =>
                setFieldValue("download.includeOriginalAudio", String(e.target.checked))
              }
              className="h-4 w-4 shrink-0 accent-primary"
            />
          </label>

          <div className="grid grid-cols-3 gap-4">
            {(
              [
                ["download.parallel.mp4", "MP4"],
                ["download.parallel.hls", "HLS"],
                ["download.parallel.youtube", "YouTube"],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="text-sm font-medium">
                Parallele Downloads: {label}
                <Input
                  type="number"
                  min={1}
                  max={16}
                  step={1}
                  value={getFieldValue(key)}
                  onChange={(event) => setFieldValue(key, event.target.value)}
                  className="mt-1"
                />
              </label>
            ))}
          </div>
          <div>
            <label htmlFor="download-categories" className="text-sm font-medium">
              Zusätzliche SABnzbd-Kategorien (optional)
            </label>
            <Input
              id="download-categories"
              value={getFieldValue("download.categories")}
              onChange={(e) => setFieldValue("download.categories", e.target.value)}
              placeholder="tv-mediathek, dokus"
              aria-invalid={categoriesFormError}
              className="mt-1"
            />
            <p className="text-xs text-muted-foreground mt-1">
              Kommagetrennt (z. B. <code>tv-mediathek, dokus</code>). Standardkategorien (
              <code>sonarr</code>, <code>tv</code>, <code>radarr</code>, <code>movies</code>)
              bleiben immer verfügbar.
            </p>
            {categoriesFormError && (
              <p role="alert" className="text-sm text-destructive mt-1">
                Ungültige Kategorien: nur Buchstaben, Ziffern, „.“, „_“ und „-“ pro Eintrag (kein
                „..“ oder „/“, keine leeren Einträge, maximal 32 Kategorien).
              </p>
            )}
          </div>
          <Button
            onClick={() =>
              void handleSave([
                "download.path",
                "download.quality",
                "download.convertToMkv",
                "download.includeSubtitles",
                "download.includeOriginalAudio",
                "download.parallel.mp4",
                "download.parallel.hls",
                "download.parallel.youtube",
                "download.categories",
              ])
            }
            disabled={categoriesFormError}
            aria-disabled={isSaving || categoriesFormError}
            aria-busy={isSaving}
          >
            {isSaving ? (
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
            ) : (
              <Save className="w-4 h-4 mr-2" />
            )}
            Speichern
          </Button>
        </CardContent>
      </Card>

      <HistoryRetentionCard form={form} />

      <Card>
        <CardHeader>
          <CardTitle>Streaming-Einstellungen</CardTitle>
          <CardDescription>Streaming und Proxy-Konfiguration</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <label className="flex items-center justify-between gap-4 text-sm">
            ORF-Suche aktivieren
            <input
              type="checkbox"
              checked={getFieldValue("provider.orf.enabled") === "true"}
              onChange={(e) => setFieldValue("provider.orf.enabled", String(e.target.checked))}
              className="h-4 w-4 accent-primary"
            />
          </label>
          <div>
            <label className="text-sm font-medium">yt-dlp Pfad (optional)</label>
            <Input
              value={getFieldValue("download.ytdlpPath")}
              onChange={(e) => setFieldValue("download.ytdlpPath", e.target.value)}
              placeholder="Leer = automatischer Download"
              className="mt-1"
            />
            <p className="text-xs text-muted-foreground mt-1">
              Pfad zur yt-dlp-Binary. Leer lassen für automatischen Download.
            </p>
          </div>
          <div>
            <label className="text-sm font-medium">Streaming-Proxy (optional)</label>
            <p className="text-xs text-muted-foreground mt-1">
              Serverseitig über PINGUFUNK_STREAMING_PROXY_URL_FILE konfigurieren. Proxy-URLs mit
              Zugangsdaten werden abgelehnt, da yt-dlp sie sonst in Prozessargumenten führen würde.
            </p>
            <Badge variant="outline">
              {settings["download.proxyUrl"] ? "Konfiguriert" : "Nicht konfiguriert"}
            </Badge>
          </div>
          <Button
            onClick={() => void handleSave(["download.ytdlpPath", "provider.orf.enabled"])}
            aria-disabled={isSaving}
            aria-busy={isSaving}
          >
            {isSaving ? (
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
            ) : (
              <Save className="w-4 h-4 mr-2" />
            )}
            Speichern
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Bell className="w-5 h-5" />
                Benachrichtigungen (Webhooks)
              </CardTitle>
              <CardDescription>
                Optionale Warnungen für dauerhaft fehlgeschlagene Downloads und bald ablaufende
                Mediathek-Titel.
              </CardDescription>
            </div>
            <Badge
              variant="outline"
              className={
                webhookStatus === "invalid"
                  ? "shrink-0 whitespace-nowrap border-destructive text-destructive"
                  : "shrink-0 whitespace-nowrap"
              }
            >
              {webhookStatus === "present"
                ? "Webhook aktiv"
                : webhookStatus === "invalid"
                  ? "Fehlkonfiguriert"
                  : "Nicht konfiguriert"}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-xs text-muted-foreground">
            Ziel-URL serverseitig über <code>PINGUFUNK_WEBHOOK_URL_FILE</code> (und optional{" "}
            <code>PINGUFUNK_WEBHOOK_TOKEN_FILE</code>) setzen. Weiterleitungen (3xx) werden
            blockiert.
          </p>
          <div>
            <label htmlFor="notifications-format" className="text-sm font-medium block">
              Payload-Format
            </label>
            <select
              id="notifications-format"
              value={getFieldValue("notifications.format") || "generic"}
              onChange={(event) => setFieldValue("notifications.format", event.target.value)}
              className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            >
              <option value="generic">Generic JSON (Standard)</option>
              <option value="ntfy">ntfy</option>
              <option value="gotify">Gotify</option>
            </select>
          </div>
          <label
            htmlFor="notifications-on-download-failed"
            className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
          >
            <span>
              <span className="block text-sm font-medium">
                Bei dauerhaft fehlgeschlagenem Download benachrichtigen
              </span>
              <span className="block text-xs text-muted-foreground mt-1">
                Sendet nach Ausschöpfung der CDN-Retries einmalig Titel, Kategorie und redaktierte
                Ursache.
              </span>
            </span>
            <input
              id="notifications-on-download-failed"
              type="checkbox"
              checked={getFieldValue("notifications.onDownloadFailed") === "true"}
              onChange={(event) =>
                setFieldValue("notifications.onDownloadFailed", String(event.target.checked))
              }
              className="h-4 w-4 shrink-0 accent-primary"
            />
          </label>
          <label
            htmlFor="notifications-on-expiring-soon"
            className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
          >
            <span>
              <span className="block text-sm font-medium">
                Bei bald ablaufenden Mediathek-Titeln benachrichtigen
              </span>
              <span className="block text-xs text-muted-foreground mt-1">
                Informiert einmalig pro überwachtem fehlendem Titel mit bekanntem Ablaufdatum
                (dedupliziert).
              </span>
            </span>
            <input
              id="notifications-on-expiring-soon"
              type="checkbox"
              checked={getFieldValue("notifications.onExpiringSoon") === "true"}
              onChange={(event) =>
                setFieldValue("notifications.onExpiringSoon", String(event.target.checked))
              }
              className="h-4 w-4 shrink-0 accent-primary"
            />
          </label>
          <div>
            <label htmlFor="notifications-expiring-days" className="text-sm font-medium block">
              Vorlaufzeit für Ablauf-Warnung (Tage, 1–14)
            </label>
            <Input
              id="notifications-expiring-days"
              type="number"
              min={1}
              max={14}
              step={1}
              value={getFieldValue("notifications.expiringDays") || "3"}
              onChange={(event) => setFieldValue("notifications.expiringDays", event.target.value)}
              className="mt-1 max-w-36"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={() =>
                void handleSave([
                  "notifications.format",
                  "notifications.onDownloadFailed",
                  "notifications.onExpiringSoon",
                  "notifications.expiringDays",
                ])
              }
              aria-disabled={isSaving}
              aria-busy={isSaving}
            >
              {isSaving ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : (
                <Save className="w-4 h-4 mr-2" />
              )}
              Speichern
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => void handleTestWebhook()}
              disabled={testingWebhook || webhookStatus !== "present"}
            >
              {testingWebhook ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : (
                <Send className="w-4 h-4 mr-2" />
              )}
              Test-Benachrichtigung senden
            </Button>
          </div>
          {webhookFeedback && (
            <output
              className={`block text-sm ${
                webhookFeedback.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"
              }`}
            >
              {webhookFeedback.message}
            </output>
          )}
        </CardContent>
      </Card>
    </>
  );
}
