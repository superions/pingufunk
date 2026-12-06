"use client";

import { useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Bell, Loader2, Save, Send } from "lucide-react";
import type { PingufunkApiKeyStatus } from "@/contexts/settings-context";
import type { useSettingsForm } from "./use-settings-form";

interface NotificationsSettingsCardProps {
  form: ReturnType<typeof useSettingsForm>;
  webhookStatus: PingufunkApiKeyStatus;
}

export function NotificationsSettingsCard({ form, webhookStatus }: NotificationsSettingsCardProps) {
  const { getFieldValue, setFieldValue, handleSave, isSaving } = form;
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
          htmlFor="notifications-on-sync-failed"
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
                "notifications.onSyncFailed",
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
  );
}
