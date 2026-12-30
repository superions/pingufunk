"use client";

import { useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Loader2, PlugZap, Save } from "lucide-react";
import type { PingufunkApiKeyStatus, useSettings } from "@/contexts/settings-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import {
  DOWNLOAD_TRANSPORT_META,
  SETTING_DEFINITIONS,
  normalizeSetting,
} from "@/lib/settings-schema";
import { HistoryRetentionCard } from "./history-retention-card";
import { BandwidthSettingsCard } from "./bandwidth-settings-card";
import { NotificationsSettingsCard } from "./notifications-settings-card";

type ProxyTestScope = "default" | "orf" | "srf" | "youtube";

interface GeneralSettingsProps {
  form: ReturnType<typeof useSettingsForm>;
  settings: NonNullable<ReturnType<typeof useSettings>["settings"]>;
  webhookStatus: PingufunkApiKeyStatus;
  secretStatuses?: Partial<Record<string, PingufunkApiKeyStatus>>;
}

const PROXY_SCOPE_ENV_KEYS: Record<Exclude<ProxyTestScope, "default">, string> = {
  orf: "PINGUFUNK_PROXY_ORF_URL",
  srf: "PINGUFUNK_PROXY_SRF_URL",
  youtube: "PINGUFUNK_PROXY_YOUTUBE_URL",
};

export function GeneralSettingsCards({
  form,
  settings,
  webhookStatus,
  secretStatuses,
}: GeneralSettingsProps) {
  const { getFieldValue, setFieldValue, handleSave, isSaving } = form;
  const downloadPathError =
    normalizeSetting("download.path", getFieldValue("download.path")) === null;
  const parallelKeys = DOWNLOAD_TRANSPORT_META.map((transport) => transport.parallelSettingKey);
  const parallelFormError = form.formError(parallelKeys);
  const categoriesFormError = form.formError(["download.categories"]);
  const autoRetryError =
    normalizeSetting(
      "download.autoRetryMaxAttempts",
      getFieldValue("download.autoRetryMaxAttempts")
    ) === null;
  const generalFormError =
    downloadPathError || parallelFormError || categoriesFormError || autoRetryError;
  const globalProxyStatus: PingufunkApiKeyStatus =
    secretStatuses?.PINGUFUNK_STREAMING_PROXY_URL ??
    (settings["download.proxyUrl"] ? "present" : "missing");
  const globalProxyConfigured = globalProxyStatus === "present";
  const [proxyScope, setProxyScope] = useState<ProxyTestScope>("default");
  const selectedScopeStatus: PingufunkApiKeyStatus =
    proxyScope === "default"
      ? globalProxyStatus
      : (secretStatuses?.[PROXY_SCOPE_ENV_KEYS[proxyScope]] ?? "missing");
  const selectedScopeRunnable =
    selectedScopeStatus === "present" ||
    (selectedScopeStatus === "missing" && globalProxyConfigured);
  const [testingProxy, setTestingProxy] = useState(false);
  const [proxyFeedback, setProxyFeedback] = useState<{ ok: boolean; message: string } | null>(null);

  const handleTestProxy = async () => {
    if (testingProxy || !selectedScopeRunnable) return;
    setTestingProxy(true);
    setProxyFeedback(null);
    try {
      const data = await apiFetch<{ success?: boolean; error?: string } | null>(
        "/api/proxy-test",
        proxyScope === "default"
          ? { method: "POST" }
          : { method: "POST", body: { scope: proxyScope } }
      );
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
          <div className="grid grid-cols-2 gap-4">
            <label
              htmlFor="download-prefer-surround-audio"
              aria-label="5.1-Surround-Tonspuren bevorzugen"
              className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
            >
              <span>
                <span className="block text-sm font-medium">5.1-Surround bevorzugen</span>
                <span className="block text-xs text-muted-foreground mt-1">
                  Wählt bei HLS-Manifesten mit <code>CHANNELS=&quot;6&quot;</code> (DD5.1 / DDP5.1)
                  bevorzugt Mehrkanalton statt Stereo.
                </span>
              </span>
              <input
                id="download-prefer-surround-audio"
                type="checkbox"
                checked={getFieldValue("download.preferSurroundAudio") === "true"}
                onChange={(e) =>
                  setFieldValue("download.preferSurroundAudio", String(e.target.checked))
                }
                className="h-4 w-4 shrink-0 accent-primary"
              />
            </label>
            <label
              htmlFor="download-include-additional-audio-tracks"
              aria-label="Weitere Zusatz-Tonspuren (AD / Klare Sprache) im MKV muxen"
              className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
            >
              <span>
                <span className="block text-sm font-medium">Zusatz-Tonspuren (AD / KS) muxen</span>
                <span className="block text-xs text-muted-foreground mt-1">
                  Muxt optionale Zusatzspuren (z. B. Audiodeskription mit{" "}
                  <code>visual_impaired</code>-Disposition, Klare Sprache) in einem FFmpeg-Pass.
                </span>
              </span>
              <input
                id="download-include-additional-audio-tracks"
                type="checkbox"
                checked={getFieldValue("download.includeAdditionalAudioTracks") === "true"}
                onChange={(e) =>
                  setFieldValue("download.includeAdditionalAudioTracks", String(e.target.checked))
                }
                className="h-4 w-4 shrink-0 accent-primary"
              />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <label
              htmlFor="download-embed-cover-art"
              aria-label="Cover-Art in MKV einbetten"
              className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
            >
              <span>
                <span className="block text-sm font-medium">Cover-Art einbetten</span>
                <span className="block text-xs text-muted-foreground mt-1">
                  Lädt verfügbare Sender-/YouTube-Vorschaubilder SSRF-geprüft (max. 5 MiB) und
                  bettet sie als MKV-Anhang ein.
                </span>
              </span>
              <input
                id="download-embed-cover-art"
                type="checkbox"
                checked={getFieldValue("download.embedCoverArt") === "true"}
                onChange={(e) => setFieldValue("download.embedCoverArt", String(e.target.checked))}
                className="h-4 w-4 shrink-0 accent-primary"
              />
            </label>
            <label
              htmlFor="download-write-nfo"
              aria-label="Kodi-/Jellyfin-/Plex-NFO-Sidecar schreiben"
              className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
            >
              <span>
                <span className="block text-sm font-medium">
                  Sidecar-<code>.nfo</code> schreiben
                </span>
                <span className="block text-xs text-muted-foreground mt-1">
                  Erzeugt eine Kodi-/Jellyfin-/Plex-kompatible <code>.nfo</code>-Metadatendatei und
                  verschiebt sie atomar neben die Videodatei.
                </span>
              </span>
              <input
                id="download-write-nfo"
                type="checkbox"
                checked={getFieldValue("download.writeNfo") === "true"}
                onChange={(e) => setFieldValue("download.writeNfo", String(e.target.checked))}
                className="h-4 w-4 shrink-0 accent-primary"
              />
            </label>
          </div>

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
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="download-auto-retry" className="text-sm font-medium">
                Automatische Wiederholungen (transiente Fehler)
              </label>
              <Input
                id="download-auto-retry"
                type="number"
                min={SETTING_DEFINITIONS["download.autoRetryMaxAttempts"].min}
                max={SETTING_DEFINITIONS["download.autoRetryMaxAttempts"].max}
                step={1}
                value={getFieldValue("download.autoRetryMaxAttempts")}
                aria-invalid={autoRetryError}
                onChange={(e) => setFieldValue("download.autoRetryMaxAttempts", e.target.value)}
                className="mt-1"
              />
              <p className="text-xs text-muted-foreground mt-1">
                Begrenztes Backoff-Retry (0–5) nur bei Netz-/5xx-/Stall-Fehlern (nie bei
                404/403/SSRF/ENOSPC).
              </p>
              {autoRetryError && (
                <p role="alert" className="text-sm text-destructive mt-1">
                  Bitte eine ganze Zahl zwischen 0 und 5 angeben.
                </p>
              )}
            </div>
            <label
              htmlFor="download-resume-across-restarts"
              aria-label="Unterbrochene Downloads über Neustarts und Retries fortsetzen"
              className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
            >
              <span>
                <span className="block text-sm font-medium">Cross-Restart-/Retry-Resume</span>
                <span className="block text-xs text-muted-foreground mt-1">
                  Behält gültige Teil-Dateien (<code>.resume.json</code>) bei retry-fähigen
                  Abbrüchen und setzt per validiertem <code>Range</code>/<code>If-Range</code> fort.
                </span>
              </span>
              <input
                id="download-resume-across-restarts"
                type="checkbox"
                checked={getFieldValue("download.resumeAcrossRestarts") !== "false"}
                onChange={(e) =>
                  setFieldValue("download.resumeAcrossRestarts", String(e.target.checked))
                }
                className="h-4 w-4 shrink-0 accent-primary"
              />
            </label>
          </div>
          <Button
            onClick={() =>
              void handleSave([
                "download.path",
                "download.quality",
                "download.convertToMkv",
                "download.includeSubtitles",
                "download.includeOriginalAudio",
                "download.preferSurroundAudio",
                "download.includeAdditionalAudioTracks",
                "download.embedCoverArt",
                "download.writeNfo",
                ...parallelKeys,
                "download.categories",
                "download.autoRetryMaxAttempts",
                "download.resumeAcrossRestarts",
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
          <label className="flex items-center justify-between gap-4 text-sm">
            ORF-Suche aktivieren
            <input
              type="checkbox"
              checked={getFieldValue("provider.orf.enabled") === "true"}
              onChange={(e) => setFieldValue("provider.orf.enabled", String(e.target.checked))}
              className="h-4 w-4 accent-primary"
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
            <p className="text-sm font-medium">Streaming- &amp; Sender-Proxys (optional)</p>
            <p className="text-xs text-muted-foreground">
              Serverseitig über <code>PINGUFUNK_STREAMING_PROXY_URL_FILE</code> (globaler Fallback)
              oder gezielt pro Sender über <code>PINGUFUNK_PROXY_ORF_URL_FILE</code>,{" "}
              <code>PINGUFUNK_PROXY_SRF_URL_FILE</code> und{" "}
              <code>PINGUFUNK_PROXY_YOUTUBE_URL_FILE</code> konfigurieren (ARD/ZDF/ARTE bleiben
              standardmäßig direkt). Authentifizierte <code>http://</code>-/<code>https://</code>
              -Proxys (<code>user:pass@host:port</code>) werden unterstützt, automatisch redaktiert
              und sicher über die Prozessumgebung statt per CLI-Argument weitergereicht;{" "}
              <code>socks5://</code> wird abgelehnt.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant="outline"
                className={
                  globalProxyStatus === "invalid"
                    ? "border-destructive text-destructive"
                    : undefined
                }
              >
                Global:{" "}
                {globalProxyStatus === "present"
                  ? "Konfiguriert"
                  : globalProxyStatus === "invalid"
                    ? "Fehlkonfiguriert"
                    : "Nicht konfiguriert"}
              </Badge>
              {(["orf", "srf", "youtube"] as const).map((scope) => {
                const status = secretStatuses?.[PROXY_SCOPE_ENV_KEYS[scope]];
                if (!status || status === "missing" || status === "unknown") return null;
                return (
                  <Badge
                    key={scope}
                    variant="outline"
                    className={
                      status === "invalid" ? "border-destructive text-destructive" : undefined
                    }
                  >
                    {scope.toUpperCase()}:{" "}
                    {status === "present" ? "Konfiguriert" : "Fehlkonfiguriert"}
                  </Badge>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="proxy-test-scope" className="sr-only">
                Proxy-Scope für Verbindungstest
              </label>
              <select
                id="proxy-test-scope"
                value={proxyScope}
                onChange={(event) => {
                  setProxyScope(event.target.value as ProxyTestScope);
                  setProxyFeedback(null);
                }}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
              >
                <option value="default">Standard (Global)</option>
                <option value="orf">ORF (AT)</option>
                <option value="srf">SRF (CH)</option>
                <option value="youtube">YouTube</option>
              </select>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleTestProxy()}
                disabled={!selectedScopeRunnable || testingProxy}
              >
                {testingProxy ? (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />
                ) : (
                  <PlugZap className="w-4 h-4 mr-1.5" />
                )}
                {testingProxy ? "Prüfe…" : "Proxy testen"}
              </Button>
            </div>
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
