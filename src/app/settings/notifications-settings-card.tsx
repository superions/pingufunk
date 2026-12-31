"use client";

import { useState } from "react";
import { Bell, Loader2, Save, Send } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useWritesEnabled } from "@/contexts/live-events-context";
import type { PingufunkApiKeyStatus } from "@/contexts/settings-context";
import type { useSettingsForm } from "@/hooks/use-settings-form";
import { ApiClientError, apiFetch } from "@/lib/api-client";
import {
  isNotificationFormat,
  isValidTelegramChatId,
  NOTIFICATION_FORMAT_META,
  NOTIFICATION_FORMATS,
  type NotificationFormat,
} from "@/lib/notification-format-meta";
import { normalizeSetting } from "@/lib/settings-schema";
import { NotificationsEventFields } from "./notifications-event-fields";

interface NotificationsSettingsCardProps {
  form: ReturnType<typeof useSettingsForm>;
  webhookStatus: PingufunkApiKeyStatus;
}

const ALL_NOTIFICATION_KEYS = [
  "notifications.format",
  "notifications.telegramChatId",
  "notifications.onDownloadCompleted",
  "notifications.onDownloadFailed",
  "notifications.onSyncFailed",
  "notifications.onWorkerAlert",
  "notifications.onDiskLow",
  "notifications.onAuthLockout",
  "notifications.onExpiringSoon",
  "notifications.expiringDays",
  "notifications.diskLowThresholdMiB",
] as const;

export function NotificationsSettingsCard({ form, webhookStatus }: NotificationsSettingsCardProps) {
  const writesEnabled = useWritesEnabled();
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
  const expiringDaysInvalid =
    normalizeSetting("notifications.expiringDays", getFieldValue("notifications.expiringDays")) ===
    null;
  const diskThresholdInvalid =
    normalizeSetting(
      "notifications.diskLowThresholdMiB",
      getFieldValue("notifications.diskLowThresholdMiB")
    ) === null;
  const hasValidationError = telegramChatIdFormError || expiringDaysInvalid || diskThresholdInvalid;
  const hasUnsavedNotificationChanges = hasUnsavedChanges(ALL_NOTIFICATION_KEYS);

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
              Optionale Warnungen für Downloads, Sync-, Worker-, Speicher- und Sicherheitsereignisse
              mit begrenztem Backoff-Retry (3 Versuche bei 5xx/429/Netzwerkfehlern).
            </CardDescription>
          </div>
          <Badge
            variant="outline"
            className={
              webhookStatus === "invalid"
                ? "shrink-0 whitespace-nowrap border-status-error-border bg-status-error-surface text-status-error"
                : webhookStatus === "present"
                  ? "shrink-0 whitespace-nowrap border-status-success-border bg-status-success-surface text-status-success"
                  : "shrink-0 whitespace-nowrap text-muted-foreground"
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
              <p role="alert" className="text-sm text-status-error mt-1">
                Ungültige Telegram Chat-ID: erwartet eine Ganzzahl (optional mit „-“) oder einen
                Kanalnamen beginnend mit „@“ (5–64 Zeichen).
              </p>
            )}
          </div>
        )}
        <NotificationsEventFields
          form={form}
          expiringDaysInvalid={expiringDaysInvalid}
          diskThresholdInvalid={diskThresholdInvalid}
        />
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
                "notifications.onWorkerAlert",
                "notifications.onDiskLow",
                "notifications.onAuthLockout",
                "notifications.onExpiringSoon",
                "notifications.expiringDays",
                "notifications.diskLowThresholdMiB",
              ]);
            }}
            disabled={hasValidationError || !writesEnabled}
            aria-disabled={isSaving || hasValidationError || !writesEnabled}
            aria-busy={isSaving}
            title={!writesEnabled ? "Im Wartungsmodus deaktiviert" : undefined}
          >
            {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            Speichern
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => void handleTestWebhook()}
            disabled={testingWebhook || webhookStatus !== "present"}
          >
            {testingWebhook ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Send className="w-4 h-4" />
            )}
            Test-Benachrichtigung senden
          </Button>
        </div>
        {hasUnsavedNotificationChanges && (
          <p className="text-xs text-status-warning">
            Verbindungstest prüft den zuletzt gespeicherten Stand.
          </p>
        )}
        {webhookFeedback && (
          <output
            className={`block text-sm ${
              webhookFeedback.ok ? "text-status-success" : "text-status-error"
            }`}
          >
            {webhookFeedback.message}
          </output>
        )}
      </CardContent>
    </Card>
  );
}
