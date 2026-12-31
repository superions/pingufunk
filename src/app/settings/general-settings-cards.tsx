"use client";

import { Loader2, Save } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { useWritesEnabled } from "@/contexts/live-events-context";
import { useLocale } from "@/contexts/locale-context";
import type { PingufunkApiKeyStatus, useSettings } from "@/contexts/settings-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import {
  DOWNLOAD_TRANSPORT_META,
  SETTING_DEFINITIONS,
  normalizeSetting,
} from "@/lib/settings-schema";
import { AppearanceLanguageCard } from "./appearance-language-card";
import { BandwidthSettingsCard } from "./bandwidth-settings-card";
import { HistoryRetentionCard } from "./history-retention-card";
import { MediaProcessingToggles } from "./media-processing-toggles";
import { NotificationsSettingsCard } from "./notifications-settings-card";
import { ResetSettingButton } from "./reset-setting-button";
import { StreamingSettingsCard } from "./streaming-settings-card";

interface GeneralSettingsProps {
  form: ReturnType<typeof useSettingsForm>;
  settings: NonNullable<ReturnType<typeof useSettings>["settings"]>;
  webhookStatus: PingufunkApiKeyStatus;
  secretStatuses?: Partial<Record<string, PingufunkApiKeyStatus>>;
}

export function GeneralSettingsCards({
  form,
  settings,
  webhookStatus,
  secretStatuses,
}: GeneralSettingsProps) {
  const { t } = useLocale();
  const writesEnabled = useWritesEnabled();
  const { getFieldValue, setFieldValue, handleSave, hasUnsavedChanges, isSaving } = form;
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

  const generalKeys = [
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
  ] as const;
  const dirty = hasUnsavedChanges(generalKeys);

  return (
    <>
      <AppearanceLanguageCard />
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle as="h2">{t("settings.general.title")}</CardTitle>
            <CardDescription>{t("settings.general.description")}</CardDescription>
          </div>
          {dirty && (
            <Badge
              variant="outline"
              className="border-status-warning-border bg-status-warning-surface text-status-warning"
            >
              {t("settings.general.unsaved")}
            </Badge>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="download-path" className="text-sm font-medium">
                {t("settings.general.downloadPath")}
              </label>
              <ResetSettingButton
                form={form}
                settingKey="download.path"
                label={t("settings.general.downloadPath")}
              />
            </div>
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
              {t("settings.general.downloadPathHelp")}
            </p>
            {downloadPathError && (
              <p role="alert" className="text-sm text-status-error mt-1">
                Ungültiger Download-Pfad: kein URL-Schema, keine Steuerzeichen und kein reines
                Leerzeichen.
              </p>
            )}
          </div>
          <div>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="download-quality" className="text-sm font-medium">
                {t("settings.general.quality")}
              </label>
              <ResetSettingButton
                form={form}
                settingKey="download.quality"
                label={t("settings.general.quality")}
              />
            </div>
            <Select
              id="download-quality"
              value={getFieldValue("download.quality")}
              onChange={(e) => setFieldValue("download.quality", e.target.value)}
              className="mt-1"
            >
              <option value="all">{t("settings.general.qualityAll")}</option>
              <option value="best">{t("settings.general.qualityBest")}</option>
              <option value="1080p">{t("settings.general.quality1080")}</option>
              <option value="720p">{t("settings.general.quality720")}</option>
              <option value="480p">{t("settings.general.quality480")}</option>
            </Select>
            <p className="text-xs text-muted-foreground mt-1">
              {t("settings.general.qualityHelp")}
            </p>
          </div>
          <MediaProcessingToggles form={form} />

          <div className="space-y-2">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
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
                      className="mt-1 tabular-nums"
                    />
                  </div>
                );
              })}
            </div>
            {parallelFormError && (
              <p role="alert" className="text-sm text-status-error">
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
              <p role="alert" className="text-sm text-status-error mt-1">
                Ungültige Kategorien: nur Buchstaben, Ziffern, „.“, „_“ und „-“ pro Eintrag (kein
                „..“ oder „/“, keine leeren Einträge, maximal 32 Kategorien).
              </p>
            )}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="download-auto-retry" className="text-sm font-medium">
                  Automatische Wiederholungen (transiente Fehler)
                </label>
                <ResetSettingButton
                  form={form}
                  settingKey="download.autoRetryMaxAttempts"
                  label="Automatische Wiederholungen"
                />
              </div>
              <Input
                id="download-auto-retry"
                type="number"
                min={SETTING_DEFINITIONS["download.autoRetryMaxAttempts"].min}
                max={SETTING_DEFINITIONS["download.autoRetryMaxAttempts"].max}
                step={1}
                value={getFieldValue("download.autoRetryMaxAttempts")}
                aria-invalid={autoRetryError}
                onChange={(e) => setFieldValue("download.autoRetryMaxAttempts", e.target.value)}
                className="mt-1 tabular-nums"
              />
              <p className="text-xs text-muted-foreground mt-1">
                Begrenztes Backoff-Retry (0–5) nur bei Netz-/5xx-/Stall-Fehlern (nie bei
                404/403/SSRF/ENOSPC).
              </p>
              {autoRetryError && (
                <p role="alert" className="text-sm text-status-error mt-1">
                  Bitte eine ganze Zahl zwischen 0 und 5 angeben.
                </p>
              )}
            </div>
            <label
              htmlFor="download-resume-across-restarts"
              aria-label="Unterbrochene Downloads über Neustarts und Retries fortsetzen"
              className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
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
            onClick={() => void handleSave([...generalKeys])}
            disabled={generalFormError || !writesEnabled}
            aria-disabled={isSaving || generalFormError || !writesEnabled}
            aria-busy={isSaving}
            title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
          >
            {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            Speichern
          </Button>
        </CardContent>
      </Card>

      <HistoryRetentionCard form={form} />
      <BandwidthSettingsCard form={form} />
      <StreamingSettingsCard form={form} settings={settings} secretStatuses={secretStatuses} />
      <NotificationsSettingsCard form={form} webhookStatus={webhookStatus} />
    </>
  );
}
