"use client";

import { Input } from "@/components/ui/input";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import type { BooleanSettingKey } from "@/lib/settings-schema";
import { ResetSettingButton } from "./reset-setting-button";

const NOTIFICATION_TOGGLES: ReadonlyArray<{
  key: BooleanSettingKey;
  id: string;
  label: string;
  description: string;
}> = [
  {
    key: "notifications.onDownloadCompleted",
    id: "notifications-on-download-completed",
    label: "Bei abgeschlossenem Download benachrichtigen",
    description: "Informiert nach erfolgreichem Download und Abschluss der Medienverarbeitung.",
  },
  {
    key: "notifications.onDownloadFailed",
    id: "notifications-on-download-failed",
    label: "Bei dauerhaft fehlgeschlagenem Download benachrichtigen",
    description:
      "Sendet nach Ausschöpfung der CDN-Retries einmalig Titel, Kategorie und redaktierte Ursache.",
  },
  {
    key: "notifications.onSyncFailed",
    id: "notifications-on-sync-failed",
    label: "Bei wiederholten Katalog-/Arr-Sync-Störungen benachrichtigen",
    description:
      "Warnt einmal täglich pro Quelle, sobald Katalog-, Sonarr- oder Radarr-Sync mindestens 3× in Folge fehlschlägt (redaktiert, ohne URLs oder API-Keys).",
  },
  {
    key: "notifications.onWorkerAlert",
    id: "notifications-on-worker-alert",
    label: "Bei Worker-, Enrichment- oder YouTube-Störungen benachrichtigen",
    description:
      "Warnt dedupliziert (1×/Tag/Quelle) bei Worker-Lease-Verlust, Enrichment-Degradation oder fehlgeschlagenen YouTube-Katalog-Scans.",
  },
  {
    key: "notifications.onDiskLow",
    id: "notifications-on-disk-low",
    label: "Bei niedrigem freiem Speicherplatz warnen",
    description:
      "Prüft periodisch im Wartungs-Scheduler gegen die konfigurierte MiB-Schwelle (Download- & Temp-Verzeichnis, dedupliziert).",
  },
  {
    key: "notifications.onAuthLockout",
    id: "notifications-on-auth-lockout",
    label: "Bei Web-UI-Login-Sperren (HTTP 429) warnen",
    description:
      "Meldet wiederholte fehlgeschlagene Web-UI-Anmeldeversuche und aktive Rate-Limit-Sperren.",
  },
  {
    key: "notifications.onExpiringSoon",
    id: "notifications-on-expiring-soon",
    label: "Bei bald ablaufenden Mediathek-Titeln benachrichtigen",
    description:
      "Informiert einmalig pro überwachtem fehlendem Titel mit bekanntem Ablaufdatum (dedupliziert).",
  },
];

interface NotificationsEventFieldsProps {
  form: ReturnType<typeof useSettingsForm>;
  expiringDaysInvalid: boolean;
  diskThresholdInvalid: boolean;
}

/** Opt-in operational alert toggles and numeric threshold inputs for `NotificationsSettingsCard`. */
export function NotificationsEventFields({
  form,
  expiringDaysInvalid,
  diskThresholdInvalid,
}: NotificationsEventFieldsProps) {
  const { getFieldValue, setFieldValue } = form;
  return (
    <>
      <div className="space-y-2.5">
        {NOTIFICATION_TOGGLES.map((item) => (
          <label
            key={item.key}
            htmlFor={item.id}
            aria-label={item.label}
            className="flex items-center justify-between gap-4 rounded-md border border-input p-3 cursor-pointer"
          >
            <span>
              <span className="block text-sm font-medium">{item.label}</span>
              <span className="block text-xs text-muted-foreground mt-1">{item.description}</span>
            </span>
            <input
              id={item.id}
              type="checkbox"
              checked={getFieldValue(item.key) === "true"}
              onChange={(event) => setFieldValue(item.key, String(event.target.checked))}
              className="h-4 w-4 shrink-0 accent-primary"
            />
          </label>
        ))}
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="notifications-expiring-days" className="text-sm font-medium">
              Vorlaufzeit für Ablauf-Warnung (Tage, 1–14)
            </label>
            <ResetSettingButton
              form={form}
              settingKey="notifications.expiringDays"
              label="Vorlaufzeit für Ablauf-Warnung"
            />
          </div>
          <Input
            id="notifications-expiring-days"
            type="number"
            min={1}
            max={14}
            step={1}
            value={getFieldValue("notifications.expiringDays")}
            aria-invalid={expiringDaysInvalid}
            onChange={(event) => setFieldValue("notifications.expiringDays", event.target.value)}
            className="mt-1 tabular-nums"
          />
          {expiringDaysInvalid && (
            <p role="alert" className="text-sm text-status-error mt-1">
              Ganze Zahl zwischen 1 und 14 eingeben.
            </p>
          )}
        </div>
        <div>
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="notifications-disk-threshold" className="text-sm font-medium">
              Speicherplatz-Warnschwelle (MiB, 256–1048576)
            </label>
            <ResetSettingButton
              form={form}
              settingKey="notifications.diskLowThresholdMiB"
              label="Speicherplatz-Warnschwelle"
            />
          </div>
          <Input
            id="notifications-disk-threshold"
            type="number"
            min={256}
            max={1_048_576}
            step={256}
            value={getFieldValue("notifications.diskLowThresholdMiB")}
            aria-invalid={diskThresholdInvalid}
            onChange={(event) =>
              setFieldValue("notifications.diskLowThresholdMiB", event.target.value)
            }
            className="mt-1 tabular-nums"
          />
          {diskThresholdInvalid && (
            <p role="alert" className="text-sm text-status-error mt-1">
              Ganze Zahl zwischen 256 und 1048576 MiB eingeben.
            </p>
          )}
        </div>
      </div>
    </>
  );
}
