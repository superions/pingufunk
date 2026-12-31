"use client";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Gauge, Loader2, Save } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { useWritesEnabled } from "@/contexts/live-events-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";

interface BandwidthSettingsCardProps {
  form: ReturnType<typeof useSettingsForm>;
}

const BANDWIDTH_KEYS = [
  "download.speedLimitKbps",
  "download.schedule.enabled",
  "download.schedule.startTime",
  "download.schedule.endTime",
  "download.schedule.speedLimitKbps",
] as const;

function formatRatePreview(rawKbps: string): string {
  const num = Number(rawKbps);
  if (!Number.isFinite(num) || num <= 0) return "Unbegrenzt";
  if (num >= 1024) return `${(num / 1024).toFixed(1)} MB/s`;
  return `${Math.trunc(num)} KB/s`;
}

export function BandwidthSettingsCard({ form }: BandwidthSettingsCardProps) {
  const writesEnabled = useWritesEnabled();
  const { getFieldValue, setFieldValue, handleSave, hasUnsavedChanges, isSaving } = form;
  const globalLimitError = form.formError(["download.speedLimitKbps"]);
  const startTimeError = form.formError(["download.schedule.startTime"]);
  const endTimeError = form.formError(["download.schedule.endTime"]);
  const scheduleLimitError = form.formError(["download.schedule.speedLimitKbps"]);
  const hasError = globalLimitError || startTimeError || endTimeError || scheduleLimitError;
  const dirty = hasUnsavedChanges(BANDWIDTH_KEYS);

  const scheduleEnabled = getFieldValue("download.schedule.enabled") === "true";
  const globalLimitVal = getFieldValue("download.speedLimitKbps");
  const scheduleLimitVal = getFieldValue("download.schedule.speedLimitKbps");

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle as="h2" className="flex items-center gap-2">
            <Gauge className="w-5 h-5" />
            Bandbreiten-Steuerung
          </CardTitle>
          <CardDescription>
            Globales Download-Limit über MP4, HLS und YouTube sowie optionales Zeitfenster (z. B.
            tagsüber gedrosselt, nachts volle Geschwindigkeit).
          </CardDescription>
        </div>
        <div className="flex items-center gap-1.5">
          {!scheduleEnabled && <Badge variant="outline">Zeitplan aus</Badge>}
          {dirty && (
            <Badge
              variant="outline"
              className="border-status-warning-border bg-status-warning-surface text-status-warning"
            >
              Ungespeichert
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div>
          <label htmlFor="download-speed-limit-kbps" className="text-sm font-medium block">
            Globales Limit (KB/s, 0 = unbegrenzt)
          </label>
          <div className="mt-1 flex items-center gap-3">
            <Input
              id="download-speed-limit-kbps"
              type="number"
              min={0}
              max={1000000}
              step={64}
              value={globalLimitVal}
              onChange={(event) => setFieldValue("download.speedLimitKbps", event.target.value)}
              aria-invalid={globalLimitError}
              className="max-w-48"
            />
            <span className="text-xs text-muted-foreground">
              Aktiv: {formatRatePreview(globalLimitVal)}
            </span>
          </div>
          <p className="text-xs text-muted-foreground mt-1">
            Wird kooperativ über parallele MP4-/YouTube-Downloads geteilt und als{" "}
            <code>--limit-rate</code> (min. 64 KB/s pro Slot) an HLS/yt-dlp übergeben. Auch über
            SABnzbd <code>mode=config&amp;name=set_speedlimit</code> steuerbar.
          </p>
          {globalLimitError && (
            <p role="alert" className="text-xs text-destructive mt-1">
              Bitte eine ganze Zahl zwischen 0 und 1.000.000 KB/s eingeben.
            </p>
          )}
        </div>

        <label
          htmlFor="download-schedule-enabled"
          aria-label="Zeitfenster-Limit aktivieren"
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
        >
          <span>
            <span className="block text-sm font-medium">Zeitfenster-Limit aktivieren</span>
            <span className="block text-xs text-muted-foreground mt-1">
              Wendet im angegebenen Zeitraum ein abweichendes Limit an (Container-Zeitzone{" "}
              <code>TZ</code>, z. B. <code>Europe/Berlin</code>; unterstützt auch Über-Nacht-Fenster
              wie <code>23:00–07:00</code>).
            </span>
          </span>
          <input
            id="download-schedule-enabled"
            type="checkbox"
            checked={scheduleEnabled}
            onChange={(event) =>
              setFieldValue("download.schedule.enabled", String(event.target.checked))
            }
            className="h-4 w-4 shrink-0 accent-primary"
          />
        </label>

        <div
          className={`grid grid-cols-1 md:grid-cols-3 gap-4 transition-opacity ${
            scheduleEnabled ? "" : "opacity-55"
          }`}
        >
          <div>
            <label htmlFor="download-schedule-start" className="text-sm font-medium block">
              Startzeit (HH:MM)
            </label>
            <Input
              id="download-schedule-start"
              type="text"
              maxLength={5}
              placeholder="07:00"
              disabled={!scheduleEnabled}
              value={getFieldValue("download.schedule.startTime")}
              onChange={(event) => setFieldValue("download.schedule.startTime", event.target.value)}
              aria-invalid={startTimeError}
              className="mt-1 tabular-nums"
            />
            {startTimeError && (
              <p role="alert" className="text-xs text-status-error mt-1">
                Format: HH:MM (00:00–23:59)
              </p>
            )}
          </div>

          <div>
            <label htmlFor="download-schedule-end" className="text-sm font-medium block">
              Endzeit (HH:MM)
            </label>
            <Input
              id="download-schedule-end"
              type="text"
              maxLength={5}
              placeholder="23:00"
              disabled={!scheduleEnabled}
              value={getFieldValue("download.schedule.endTime")}
              onChange={(event) => setFieldValue("download.schedule.endTime", event.target.value)}
              aria-invalid={endTimeError}
              className="mt-1 tabular-nums"
            />
            {endTimeError && (
              <p role="alert" className="text-xs text-status-error mt-1">
                Format: HH:MM (00:00–23:59)
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="download-schedule-speed-limit-kbps"
              className="text-sm font-medium block"
            >
              Zeitfenster-Limit (KB/s)
            </label>
            <Input
              id="download-schedule-speed-limit-kbps"
              type="number"
              min={0}
              max={1000000}
              step={64}
              disabled={!scheduleEnabled}
              value={scheduleLimitVal}
              onChange={(event) =>
                setFieldValue("download.schedule.speedLimitKbps", event.target.value)
              }
              aria-invalid={scheduleLimitError}
              className="mt-1 tabular-nums"
            />
            <p className="text-xs text-muted-foreground mt-1">
              {formatRatePreview(scheduleLimitVal)}
            </p>
            {scheduleLimitError && (
              <p role="alert" className="text-xs text-status-error mt-1">
                0–1.000.000 KB/s
              </p>
            )}
          </div>
        </div>

        <Button
          onClick={() => void handleSave([...BANDWIDTH_KEYS])}
          disabled={hasError || !writesEnabled}
          aria-disabled={isSaving || hasError || !writesEnabled}
          aria-busy={isSaving}
          title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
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
  );
}
