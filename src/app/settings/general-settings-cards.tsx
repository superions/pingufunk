"use client";

import { useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Loader2, PlugZap, Save } from "lucide-react";
import type { PingufunkApiKeyStatus, useSettings } from "@/contexts/settings-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import type { CredentialSettingKey } from "@/lib/settings-redaction";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import {
  DOWNLOAD_TRANSPORT_META,
  SETTING_DEFINITIONS,
  normalizeSetting,
} from "@/lib/settings-schema";
import { HistoryRetentionCard } from "./history-retention-card";
import { BandwidthSettingsCard } from "./bandwidth-settings-card";
import { NotificationsSettingsCard } from "./notifications-settings-card";

interface GeneralSettingsProps {
  form: ReturnType<typeof useSettingsForm>;
  settings: NonNullable<ReturnType<typeof useSettings>["settings"]>;
  webhookStatus: PingufunkApiKeyStatus;
  youtubeCookiesStatus?: PingufunkApiKeyStatus;
  invalidCredentials?: readonly CredentialSettingKey[];
}

const YOUTUBE_COOKIES_STATUS_BADGE: Record<
  PingufunkApiKeyStatus,
  { label: string; className?: string }
> = {
  present: { label: "Konfiguriert" },
  missing: { label: "Nicht konfiguriert" },
  invalid: { label: "Fehlkonfiguriert", className: "border-destructive text-destructive" },
  unknown: { label: "Unbekannt" },
};

export function GeneralSettingsCards({
  form,
  settings,
  webhookStatus,
  youtubeCookiesStatus = "unknown",
  invalidCredentials = [],
}: GeneralSettingsProps) {
  const youtubeCookiesBadge = YOUTUBE_COOKIES_STATUS_BADGE[youtubeCookiesStatus];
  const { getFieldValue, setFieldValue, handleSave, isSaving } = form;
  const downloadPathError =
    normalizeSetting("download.path", getFieldValue("download.path")) === null;
  const parallelKeys = DOWNLOAD_TRANSPORT_META.map((transport) => transport.parallelSettingKey);
  const parallelFormError = form.formError(parallelKeys);
  const categoriesFormError = form.formError(["download.categories"]);
  const generalFormError = downloadPathError || parallelFormError || categoriesFormError;
  const proxyDefaultInvalid = invalidCredentials.includes("download.proxyUrl");
  const proxyOrfInvalid = invalidCredentials.includes("download.proxyUrl.orf");
  const proxySrfInvalid = invalidCredentials.includes("download.proxyUrl.srf");
  const proxyInvalid = proxyDefaultInvalid || proxyOrfInvalid || proxySrfInvalid;
  const proxyDefaultConfigured = !proxyDefaultInvalid && Boolean(settings["download.proxyUrl"]);
  const proxyOrfConfigured = !proxyOrfInvalid && Boolean(settings["download.proxyUrl.orf"]);
  const proxySrfConfigured = !proxySrfInvalid && Boolean(settings["download.proxyUrl.srf"]);
  const proxyConfigured = proxyDefaultConfigured || proxyOrfConfigured || proxySrfConfigured;
  const activeProxyScope: "default" | "orf" | "srf" = proxyDefaultConfigured
    ? "default"
    : proxyOrfConfigured
      ? "orf"
      : "srf";
  const [testingProxy, setTestingProxy] = useState(false);
  const [proxyFeedback, setProxyFeedback] = useState<{ ok: boolean; message: string } | null>(null);

  const handleTestProxy = async () => {
    if (testingProxy || !proxyConfigured) return;
    setTestingProxy(true);
    setProxyFeedback(null);
    try {
      const data = await apiFetch<{ success?: boolean; error?: string } | null>("/api/proxy-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: activeProxyScope }),
      });
      if (data?.success) {
        setProxyFeedback({ ok: true, message: "Proxy erreichbar (yt-dlp-Test erfolgreich)." });
      } else {
        setProxyFeedback({
          ok: false,
          message: data?.error || "Proxy-Test fehlgeschlagen.",
        });
      }
    } catch (err) {
      setProxyFeedback({
        ok: false,
        message:
          err instanceof ApiClientError && err.message.trim().length > 0
            ? err.message
            : "Proxy-Test konnte nicht gestartet werden.",
      });
    } finally {
      setTestingProxy(false);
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
            <label htmlFor="download-path" className="text-sm font-medium">
              Download-Pfad
            </label>
            <Input
              id="download-path"
              value={getFieldValue("download.path")}
              onChange={(e) => setFieldValue("download.path", e.target.value)}
              placeholder="/downloads"
              aria-invalid={downloadPathError}
              aria-describedby="download-path-help"
              className="mt-1"
            />
            <p id="download-path-help" className="text-xs text-muted-foreground mt-1">
              Verzeichnis für heruntergeladene Dateien
            </p>
            {downloadPathError && (
              <p role="alert" className="text-sm text-destructive mt-1">
                Ungültiger Download-Pfad: kein URL-Schema, keine Steuerzeichen und kein reines
                Leerzeichen.
              </p>
            )}
          </div>
          <div>
            <label htmlFor="download-quality" className="text-sm font-medium">
              Bevorzugte Qualität
            </label>
            <select
              id="download-quality"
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
          <label
            htmlFor="download-convert-to-mkv"
            aria-label="MP4 in MKV konvertieren"
            className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
          >
            <span>
              <span className="block text-sm font-medium">MP4 in MKV konvertieren</span>
              <span className="block text-xs text-muted-foreground mt-1">
                Deaktivieren, wenn ein externes Tool wie Tdarr die Medienverarbeitung übernimmt.
                Heruntergeladene MP4-Dateien bleiben dann unverändert.
              </span>
            </span>
            <input
              id="download-convert-to-mkv"
              type="checkbox"
              checked={getFieldValue("download.convertToMkv") !== "false"}
              onChange={(e) => setFieldValue("download.convertToMkv", String(e.target.checked))}
              className="h-4 w-4 shrink-0 accent-primary"
            />
          </label>
          <label
            htmlFor="download-include-subtitles"
            aria-label="Untertitel herunterladen und einbetten"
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
            aria-label="Originalton als zweite Tonspur beibehalten"
            className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
          >
            <span>
              <span className="block text-sm font-medium">
                Originalton als zweite Tonspur beibehalten
              </span>
              <span className="block text-xs text-muted-foreground mt-1">
                ARD (MP4→MKV), ARTE &amp; ZDF/3sat (HLS→MKV): behält neben Deutsch (Standard) eine
                verifizierte Originaltonspur bei — niemals Audiodeskription.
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
          <label
            htmlFor="download-auto-retry-on-restart"
            aria-label="Unterbrochene Downloads nach Neustart automatisch fortsetzen"
            className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
          >
            <span>
              <span className="block text-sm font-medium">
                Unterbrochene Downloads nach Neustart automatisch fortsetzen (max. 1×)
              </span>
              <span className="block text-xs text-muted-foreground mt-1">
                Opt-in: Reicht beim Neustart unterbrochene Jobs einmalig sauber neu in die
                Warteschlange ein (inkl. Bereinigung unvollständiger Staging-Dateien). Nach einem
                erneuten Abbruch wird der Job dauerhaft als fehlgeschlagen markiert.
              </span>
            </span>
            <input
              id="download-auto-retry-on-restart"
              type="checkbox"
              checked={getFieldValue("download.autoRetryOnRestart") === "true"}
              onChange={(e) =>
                setFieldValue("download.autoRetryOnRestart", String(e.target.checked))
              }
              className="h-4 w-4 shrink-0 accent-primary"
            />
          </label>

          <div className="space-y-2">
            <div className="grid grid-cols-3 gap-4">
              {DOWNLOAD_TRANSPORT_META.map(({ id, label, parallelSettingKey }) => {
                const definition = SETTING_DEFINITIONS[parallelSettingKey];
                const invalid =
                  normalizeSetting(parallelSettingKey, getFieldValue(parallelSettingKey)) === null;
                return (
                  <div key={id}>
                    <label htmlFor={`download-parallel-${id}`} className="text-sm font-medium">
                      Parallele Downloads: {label}
                    </label>
                    <Input
                      id={`download-parallel-${id}`}
                      type="number"
                      min={definition.min}
                      max={definition.max}
                      step={1}
                      value={getFieldValue(parallelSettingKey)}
                      aria-invalid={invalid}
                      onChange={(event) => setFieldValue(parallelSettingKey, event.target.value)}
                      className="mt-1"
                    />
                  </div>
                );
              })}
            </div>
            {parallelFormError && (
              <p role="alert" className="text-sm text-destructive">
                Parallele Downloads müssen ganze Zahlen zwischen 1 und 16 sein; leere Felder wählen
                keinen Default.
              </p>
            )}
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
                "download.autoRetryOnRestart",
                ...parallelKeys,
                "download.categories",
              ])
            }
            disabled={generalFormError}
            aria-disabled={isSaving || generalFormError}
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

      <BandwidthSettingsCard form={form} />

      <Card>
        <CardHeader>
          <CardTitle>Streaming-Einstellungen</CardTitle>
          <CardDescription>Streaming und Proxy-Konfiguration</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <label
            htmlFor="provider-orf-enabled"
            aria-label="ORF-Suche aktivieren"
            className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
          >
            <span>
              <span className="block text-sm font-medium">ORF-Suche aktivieren</span>
              <span className="block text-xs text-muted-foreground mt-1">
                Bindet ORF-ON-Suchergebnisse zusätzlich zur MediathekView-Filmliste ein (bei
                Geoblocking optional mit <code>PINGUFUNK_PROXY_ORF_URL_FILE</code>).
              </span>
            </span>
            <input
              id="provider-orf-enabled"
              type="checkbox"
              checked={getFieldValue("provider.orf.enabled") === "true"}
              onChange={(e) => setFieldValue("provider.orf.enabled", String(e.target.checked))}
              className="h-4 w-4 shrink-0 accent-primary"
            />
          </label>
          <label
            htmlFor="provider-srf-enabled"
            aria-label="SRF-Suche aktivieren"
            className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
          >
            <span>
              <span className="block text-sm font-medium">SRF-Suche aktivieren</span>
              <span className="block text-xs text-muted-foreground mt-1">
                Öffentliches <code>il.srgssr.ch</code>-Enrichment funktioniert ohne Secrets; die
                SRF-Live-Suche erfordert SRG-SSR-OAuth (
                <code>PINGUFUNK_SRGSSR_CONSUMER_KEY_FILE</code> / <code>_SECRET_FILE</code>).
              </span>
            </span>
            <input
              id="provider-srf-enabled"
              type="checkbox"
              checked={getFieldValue("provider.srf.enabled") === "true"}
              onChange={(e) => setFieldValue("provider.srf.enabled", String(e.target.checked))}
              className="h-4 w-4 shrink-0 accent-primary"
            />
          </label>
          <div>
            <p className="text-sm font-medium">yt-dlp Binary</p>
            <p className="text-xs text-muted-foreground mt-1">
              Serverseitig über <code>PINGUFUNK_YTDLP_PATH</code> konfigurierbar (im Container
              standardmäßig gebündelt unter <code>/app/ytdlp/yt-dlp</code>; ungesetzt nutzt den
              automatischen Pfad).
            </p>
          </div>
          <div className="space-y-2">
            <p className="text-sm font-medium">YouTube-Cookies (optional)</p>
            <p className="text-xs text-muted-foreground">
              Serverseitig über <code>PINGUFUNK_YTDLP_COOKIES_FILE</code> (absoluter Pfad zu einer
              regulären Netscape-<code>cookies.txt</code>) konfigurieren. Wird ausschließlich für
              YouTube-<code>yt-dlp</code>-Metadatenabrufe per flüchtiger Kopie verwendet — niemals
              für Sender-HLS-Streams und niemals exportiert oder geloggt.
            </p>
            <Badge variant="outline" className={youtubeCookiesBadge.className}>
              {youtubeCookiesBadge.label}
            </Badge>
            {youtubeCookiesStatus === "invalid" && (
              <p role="alert" className="text-xs text-destructive">
                <code>PINGUFUNK_YTDLP_COOKIES_FILE</code> ist kein absoluter regulärer Dateipfad,
                nicht lesbar, leer, binär oder größer als 1 MiB. YouTube-Metadatenabrufe lehnen den
                Zugriff fail-closed ab, bis die Konfiguration korrigiert wurde.
              </p>
            )}
          </div>
          <div className="space-y-2">
            <p className="text-sm font-medium">Streaming-Proxy (optional)</p>
            <p className="text-xs text-muted-foreground">
              Serverseitig über <code>PINGUFUNK_STREAMING_PROXY_URL_FILE</code> (sowie optional pro
              Sender über <code>PINGUFUNK_PROXY_ORF_URL_FILE</code> /{" "}
              <code>PINGUFUNK_PROXY_SRF_URL_FILE</code>) konfigurieren. Proxy-Zugangsdaten werden
              niemals in <code>yt-dlp</code>-Prozessargumenten geführt.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant="outline"
                className={proxyInvalid ? "border-destructive text-destructive" : undefined}
              >
                {proxyInvalid
                  ? "Fehlkonfiguriert"
                  : proxyConfigured
                    ? "Konfiguriert"
                    : "Nicht konfiguriert"}
              </Badge>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleTestProxy()}
                disabled={!proxyConfigured || testingProxy}
              >
                {testingProxy ? (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />
                ) : (
                  <PlugZap className="w-4 h-4 mr-1.5" />
                )}
                {testingProxy ? "Prüfe…" : "Proxy testen"}
              </Button>
            </div>
            {proxyInvalid && (
              <p role="alert" className="text-xs text-destructive">
                Mindestens eine Proxy-Konfiguration (<code>PINGUFUNK_STREAMING_PROXY_URL_FILE</code>{" "}
                / <code>PINGUFUNK_PROXY_ORF_URL_FILE</code> /{" "}
                <code>PINGUFUNK_PROXY_SRF_URL_FILE</code>) ist nicht lesbar, leer, widersprüchlich
                oder syntaktisch ungültig.
              </p>
            )}
            {proxyFeedback && (
              <output
                className={`block text-xs ${
                  proxyFeedback.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"
                }`}
              >
                {proxyFeedback.message}
              </output>
            )}
          </div>
          <Button
            onClick={() => void handleSave(["provider.orf.enabled", "provider.srf.enabled"])}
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

      <NotificationsSettingsCard form={form} webhookStatus={webhookStatus} />
    </>
  );
}
