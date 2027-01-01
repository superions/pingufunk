"use client";

import { useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Bell, Loader2, Save, Send } from "lucide-react";
import type { PingufunkApiKeyStatus } from "@/contexts/settings-context";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import {
  isNotificationFormat,
  isValidTelegramChatId,
  NOTIFICATION_FORMAT_META,
  NOTIFICATION_FORMATS,
  type NotificationFormat,
} from "@/lib/notification-format-meta";
import { normalizeSetting } from "@/lib/settings-schema";
import type { useSettingsForm } from "@/hooks/use-settings-form";

interface NotificationsSettingsCardProps {
  form: ReturnType<typeof useSettingsForm>;
  webhookStatus: PingufunkApiKeyStatus;
}

export function NotificationsSettingsCard({ form, webhookStatus }: NotificationsSettingsCardProps) {
  const { getFieldValue, setFieldValue, handleSave, isSaving, hasUnsavedChanges } = form;
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [webhookFeedback, setWebhookFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const rawFormat = getFieldValue("notifications.format") || "generic";
  const selectedFormat: NotificationFormat = isNotificationFormat(rawFormat)
    ? rawFormat
    : "generic";
  const selectedMeta = NOTIFICATION_FORMAT_META[selectedFormat];
  const telegramChatIdValue = getFieldValue("notifications.telegramChatId");
  const telegramChatIdInvalid =
    selectedMeta.requiresTelegramChatId &&
    telegramChatIdValue.trim().length > 0 &&
    !isValidTelegramChatId(telegramChatIdValue);
  const telegramChatIdFormError =
    telegramChatIdInvalid ||
    (selectedMeta.requiresTelegramChatId && form.formError(["notifications.telegramChatId"]));
  const expiringDaysValue = getFieldValue("notifications.expiringDays");
  const expiringDaysInvalid =
    normalizeSetting("notifications.expiringDays", expiringDaysValue) === null;
  const hasUnsavedNotificationChanges = hasUnsavedChanges([
    "notifications.format",
    "notifications.telegramChatId",
    "notifications.onDownloadCompleted",
    "notifications.onDownloadFailed",
    "notifications.onSyncFailed",
    "notifications.onExpiringSoon",
    "notifications.expiringDays",
  ]);

  const handleTestWebhook = async () => {
    if (testingWebhook) return;
    setTestingWebhook(true);
    setWebhookFeedback(null);
    try {
      const data = await apiFetch<{
        ok?: boolean;
        message?: string;
        error?: string;
      } | null>("/api/notifications/test", { method: "POST" });
      setWebhookFeedback({
        ok: Boolean(data?.ok),
        message: data?.message ?? data?.error ?? "Test-Benachrichtigung gesendet.",
      });
    } catch (err) {
      setWebhookFeedback({
        ok: false,
        message:
          err instanceof ApiClientError
            ? err.message
            : "Test-Benachrichtigung konnte nicht gesendet werden.",
      });
    } finally {
      setTestingWebhook(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Bell className="w-5 h-5" />
              Benachrichtigungen (Webhooks)
            </CardTitle>
            <CardDescription>
              Optionale Warnungen für dauerhaft fehlgeschlagene Downloads, wiederholte
              Sync-Störungen und bald ablaufende Mediathek-Titel.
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
          <code>PINGUFUNK_WEBHOOK_TOKEN_FILE</code>) setzen. Weiterleitungen (3xx) werden blockiert.
        </p>
        <div>
          <label htmlFor="notifications-format" className="text-sm font-medium block">
            Payload-Format
          </label>
          <select
            id="notifications-format"
            value={selectedFormat}
            onChange={(event) => setFieldValue("notifications.format", event.target.value)}
            className="mt-1 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          >
            {NOTIFICATION_FORMATS.map((format) => (
              <option key={format} value={format}>
                {NOTIFICATION_FORMAT_META[format].label}
              </option>
            ))}
          </select>
          <p className="text-xs text-muted-foreground mt-1">{selectedMeta.hint}</p>
        </div>
        {selectedMeta.requiresTelegramChatId && (
          <div>
            <label htmlFor="notifications-telegram-chat-id" className="text-sm font-medium block">
              Telegram Chat-ID
            </label>
            <Input
              id="notifications-telegram-chat-id"
              value={telegramChatIdValue}
              onChange={(event) =>
                setFieldValue("notifications.telegramChatId", event.target.value)
              }
              placeholder="-1001234567890 oder @mein_kanal"
              aria-invalid={telegramChatIdFormError}
              className="mt-1"
            />
            <p className="text-xs text-muted-foreground mt-1">
              Numerische Chat-/Gruppen-ID (z. B. <code>-1001234567890</code>) oder öffentlicher
              Kanalname (z. B. <code>@mein_kanal</code>). Nicht geheim; Bot-Token bleibt strikt in{" "}
              <code>PINGUFUNK_WEBHOOK_URL_FILE</code>.
            </p>
            {telegramChatIdFormError && (
              <p role="alert" className="text-sm text-destructive mt-1">
                Ungültige Telegram Chat-ID: erwartet eine Ganzzahl (optional mit „-“) oder einen
                Kanalnamen beginnend mit „@“ (5–64 Zeichen).
              </p>
            )}
          </div>
        )}
        <label
          htmlFor="notifications-on-download-completed"
          aria-label="Bei abgeschlossenem Download benachrichtigen"
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
        >
          <span>
            <span className="block text-sm font-medium">
              Bei abgeschlossenem Download benachrichtigen
            </span>
            <span className="block text-xs text-muted-foreground mt-1">
              Informiert nach erfolgreichem Abschluss mit Titel, Kategorie, Dateigröße und
              Transferdauer (Standard: aus).
            </span>
          </span>
          <input
            id="notifications-on-download-completed"
            type="checkbox"
            checked={getFieldValue("notifications.onDownloadCompleted") === "true"}
            onChange={(event) =>
              setFieldValue("notifications.onDownloadCompleted", String(event.target.checked))
            }
            className="h-4 w-4 shrink-0 accent-primary"
          />
        </label>
        <label
          htmlFor="notifications-on-download-failed"
          aria-label="Bei dauerhaft fehlgeschlagenem Download benachrichtigen"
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
          htmlFor="notifications-on-sync-failed"
          aria-label="Bei wiederholten Katalog-/Arr-Sync-Störungen benachrichtigen"
          className="flex items-center justify-between gap-4 rounded-md border border-input p-3"
        >
          <span>
            <span className="block text-sm font-medium">
              Bei wiederholten Katalog-/Arr-Sync-Störungen benachrichtigen
            </span>
            <span className="block text-xs text-muted-foreground mt-1">
              Warnt einmal täglich pro Quelle, sobald Katalog-, Sonarr- oder Radarr-Sync mindestens
              3× in Folge fehlschlägt (redaktiert, ohne URLs oder API-Keys).
            </span>
          </span>
          <input
            id="notifications-on-sync-failed"
            type="checkbox"
            checked={getFieldValue("notifications.onSyncFailed") === "true"}
            onChange={(event) =>
              setFieldValue("notifications.onSyncFailed", String(event.target.checked))
            }
            className="h-4 w-4 shrink-0 accent-primary"
          />
        </label>
        <label
          htmlFor="notifications-on-expiring-soon"
          aria-label="Bei bald ablaufenden Mediathek-Titeln benachrichtigen"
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
            value={expiringDaysValue}
            aria-invalid={expiringDaysInvalid}
            onChange={(event) => setFieldValue("notifications.expiringDays", event.target.value)}
            className="mt-1 max-w-36"
          />
          {expiringDaysInvalid && (
            <p role="alert" className="text-sm text-destructive mt-1">
              Ganze Zahl zwischen 1 und 14 eingeben.
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            onClick={() => {
              const includeChatId =
                selectedMeta.requiresTelegramChatId ||
                telegramChatIdValue.trim() === "" ||
                isValidTelegramChatId(telegramChatIdValue);
              void handleSave([
                "notifications.format",
                ...(includeChatId ? (["notifications.telegramChatId"] as const) : []),
                "notifications.onDownloadCompleted",
                "notifications.onDownloadFailed",
                "notifications.onSyncFailed",
                "notifications.onExpiringSoon",
                "notifications.expiringDays",
              ]);
            }}
            disabled={telegramChatIdFormError || expiringDaysInvalid}
            aria-disabled={isSaving || telegramChatIdFormError || expiringDaysInvalid}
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
        {hasUnsavedNotificationChanges && (
          <p className="text-xs text-amber-600 dark:text-amber-400">
            Verbindungstest prüft den zuletzt gespeicherten Stand.
          </p>
        )}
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
  );
}
