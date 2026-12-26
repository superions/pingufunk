"use client";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Loader2, Save } from "lucide-react";
import type { PingufunkApiKeyStatus, useSettings } from "@/contexts/settings-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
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
}

export function GeneralSettingsCards({ form, settings, webhookStatus }: GeneralSettingsProps) {
  const { getFieldValue, setFieldValue, handleSave, isSaving } = form;
  const downloadPathError =
    normalizeSetting("download.path", getFieldValue("download.path")) === null;
  const parallelKeys = DOWNLOAD_TRANSPORT_META.map((transport) => transport.parallelSettingKey);
  const parallelFormError = form.formError(parallelKeys);
  const categoriesFormError = form.formError(["download.categories"]);
  const generalFormError = downloadPathError || parallelFormError || categoriesFormError;
  const ytdlpPathError =
    normalizeSetting("download.ytdlpPath", getFieldValue("download.ytdlpPath")) === null;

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
            <label htmlFor="download-ytdlp-path" className="text-sm font-medium">
              yt-dlp Pfad (optional)
            </label>
            <Input
              id="download-ytdlp-path"
              value={getFieldValue("download.ytdlpPath")}
              onChange={(e) => setFieldValue("download.ytdlpPath", e.target.value)}
              placeholder="Leer = automatischer Download"
              aria-invalid={ytdlpPathError}
              className="mt-1"
            />
            <p className="text-xs text-muted-foreground mt-1">
              Pfad zur yt-dlp-Binary. Leer lassen für automatischen Download.
            </p>
            {ytdlpPathError && (
              <p role="alert" className="text-sm text-destructive mt-1">
                Ungültiger yt-dlp-Pfad: kein URL-Schema, keine Steuerzeichen und kein reines
                Leerzeichen.
              </p>
            )}
          </div>
          <div>
            <p className="text-sm font-medium">Streaming-Proxy (optional)</p>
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
            disabled={ytdlpPathError}
            aria-disabled={isSaving || ytdlpPathError}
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
