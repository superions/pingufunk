import { describeError, logger, redactText } from "./logger";
import { loadSentNotificationMap, mergeSentNotificationKeys } from "./notification-dedup";
import type { NotificationFormat } from "./notification-format-meta";
import {
  formatWebhookRequest,
  type NotificationEvent,
  type NotificationPayload,
} from "./notification-formats";
import {
  getWebhookConfig,
  getWebhookStatus,
  sendWebhookNotification,
  type WebhookSendOptions,
} from "./notification-transport";
import { createProcessSingleton } from "./process-singleton";
import { getBooleanSetting } from "./settings";
import { writesEnabled } from "./write-gate";

export {
  formatWebhookRequest,
  getWebhookConfig,
  getWebhookStatus,
  sendWebhookNotification,
  type NotificationFormat,
  type NotificationPayload,
};

export type SyncFailureSource = "catalogue" | "sonarr" | "radarr";
type WorkerAlertKind = "lease_lost" | "enrichment_degraded" | "youtube_refresh_failed";
export const SYNC_FAILURE_ALERT_THRESHOLD = 3;

export interface ExpiringNotificationItem {
  /** Stable deduplication key (e.g. `series:12345` or `movie:67890`). */
  dedupKey: string;
  title: string;
  mediaType: "series" | "movie";
  availableUntil: string;
  remainingDays: number;
}

type DeliveryTestOptions = Pick<WebhookSendOptions, "fetchImpl" | "retryDelaysMs"> & {
  nowMs?: number;
};

const inFlightDedupKeys = createProcessSingleton(
  "notifications.inFlightDedupKeys",
  () => new Set<string>()
);
const inMemoryAuthLockoutDedup = createProcessSingleton(
  "notifications.inMemoryAuthLockoutDedup",
  () => new Map<string, number>()
);

function redactOperationalError(raw: string): string {
  return redactText(raw)
    .replace(/\bhttps?:\/\/\S+/gi, "[url-redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

/** Send a test notification initiated manually from /settings (interactive, no retry wait). */
export async function sendTestNotification(
  fetchImpl?: typeof fetch
): Promise<{ ok: boolean; status?: number; format: NotificationFormat; message: string }> {
  const result = await sendWebhookNotification(
    {
      event: "notification.test",
      title: "Pingufunk Test-Benachrichtigung",
      message:
        "Verbindung zum Benachrichtigungs-Webhook erfolgreich geprüft. Pingufunk kann Warnungen zustellen.",
      severity: "info",
      details: { test: true },
    },
    { fetchImpl, retry: false }
  );
  return result.ok
    ? {
        ok: true,
        status: result.status,
        format: result.format,
        message: `Test-Benachrichtigung erfolgreich gesendet (${result.format}, HTTP ${result.status ?? 200}).`,
      }
    : {
        ok: false,
        status: result.status,
        format: result.format,
        message: result.error ?? "Webhook-Versand fehlgeschlagen",
      };
}

async function sendOptInAlert(
  settingKey: "notifications.onDownloadCompleted" | "notifications.onDownloadFailed",
  payload: NotificationPayload,
  options?: DeliveryTestOptions
): Promise<boolean> {
  try {
    if (!(await getBooleanSetting(settingKey))) return false;
    if ((await getWebhookConfig()).state !== "enabled") return false;
    const result = await sendWebhookNotification(payload, {
      fetchImpl: options?.fetchImpl,
      retry: true,
      retryDelaysMs: options?.retryDelaysMs,
      logFailureActivity: true,
    });
    if (!result.ok) {
      logger.warn("Notifications", "Webhook delivery failed", {
        event: payload.event,
        format: result.format,
        status: result.status ?? null,
        reason: result.error ?? "unknown",
      });
    }
    return result.ok;
  } catch (error) {
    logger.warn("Notifications", "Unexpected webhook delivery error", {
      event: payload.event,
      ...describeError(error),
    });
    return false;
  }
}

/** Fire-and-forget opt-in notification for a completed download job. */
export function notifyDownloadCompleted(
  input: { title: string; category: string; sizeMb: number; durationSec: number },
  options?: DeliveryTestOptions
): Promise<boolean> {
  return sendOptInAlert(
    "notifications.onDownloadCompleted",
    {
      event: "download.completed",
      title: `Download abgeschlossen: ${input.title}`,
      message: `Kategorie: ${input.category}\nGröße: ${input.sizeMb} MB · Dauer: ${input.durationSec}s`,
      severity: "info",
      details: { ...input },
    },
    options
  );
}

/** Fire-and-forget opt-in notification for a permanently failed download job. */
export function notifyDownloadFailed(
  input: { title: string; category: string; error: string },
  fetchImpl?: typeof fetch,
  retryDelaysMs?: readonly number[]
): Promise<boolean> {
  const redactedError = redactText(input.error).slice(0, 300);
  return sendOptInAlert(
    "notifications.onDownloadFailed",
    {
      event: "download.failed",
      title: `Download fehlgeschlagen: ${input.title}`,
      message: `Kategorie: ${input.category}\nUrsache: ${redactedError}`,
      severity: "error",
      details: { title: input.title, category: input.category, error: redactedError },
    },
    { fetchImpl, retryDelaysMs }
  );
}

/** Send deduplicated expiry warnings for monitored missing inventory items expiring soon. */
export async function notifyExpiringSoonItems(
  items: ExpiringNotificationItem[],
  options?: DeliveryTestOptions
): Promise<{ sentCount: number; skippedDuplicates: number }> {
  try {
    if (!writesEnabled() || items.length === 0) return { sentCount: 0, skippedDuplicates: 0 };
    if (!(await getBooleanSetting("notifications.onExpiringSoon"))) {
      return { sentCount: 0, skippedDuplicates: 0 };
    }
    if ((await getWebhookConfig()).state !== "enabled") {
      return { sentCount: 0, skippedDuplicates: 0 };
    }

    const nowMs = options?.nowMs ?? Date.now();
    const sentMap = await loadSentNotificationMap(nowMs);
    const newlySent: Record<string, number> = {};
    const unsent: Array<{ item: ExpiringNotificationItem; compositeKey: string }> = [];
    let skippedDuplicates = 0;

    for (const item of items) {
      const compositeKey = `${item.dedupKey}@${item.availableUntil.slice(0, 10)}`;
      if (Object.hasOwn(sentMap, compositeKey)) skippedDuplicates += 1;
      else unsent.push({ item, compositeKey });
    }
    if (unsent.length === 0) return { sentCount: 0, skippedDuplicates };

    let sentCount = 0;
    for (const { item, compositeKey } of unsent) {
      const typeLabel = item.mediaType === "movie" ? "Film" : "Serie";
      const daysText =
        item.remainingDays <= 1 ? "in weniger als 24 Stunden" : `in ${item.remainingDays} Tagen`;
      const result = await sendWebhookNotification(
        {
          event: "inventory.expiring",
          title: `Mediathek-Ablauf: ${item.title}`,
          message: `${typeLabel} „${item.title}“ läuft ${daysText} aus (verfügbar bis ${item.availableUntil.slice(0, 10)}).`,
          severity: "warning",
          details: {
            title: item.title,
            mediaType: item.mediaType,
            availableUntil: item.availableUntil,
            remainingDays: item.remainingDays,
          },
        },
        {
          fetchImpl: options?.fetchImpl,
          retry: true,
          retryDelaysMs: options?.retryDelaysMs,
          logFailureActivity: true,
        }
      );
      if (result.ok) {
        newlySent[compositeKey] = nowMs;
        sentCount += 1;
      }
    }
    if (sentCount > 0) await mergeSentNotificationKeys(newlySent, nowMs);
    return { sentCount, skippedDuplicates };
  } catch (error) {
    logger.warn("Notifications", "Unexpected error while sending expiry notifications", {
      ...describeError(error),
    });
    return { sentCount: 0, skippedDuplicates: 0 };
  }
}

async function sendDeduplicatedAlert(input: {
  settingKey:
    | "notifications.onSyncFailed"
    | "notifications.onWorkerAlert"
    | "notifications.onDiskLow"
    | "notifications.onAuthLockout";
  dedupKey: string;
  payload: NotificationPayload;
  allowReadOnlyMemoryDedup?: boolean;
  options?: DeliveryTestOptions;
}): Promise<boolean> {
  const canWrite = writesEnabled();
  if (!canWrite && !input.allowReadOnlyMemoryDedup) return false;
  if (inFlightDedupKeys.has(input.dedupKey)) return false;
  if (input.allowReadOnlyMemoryDedup && inMemoryAuthLockoutDedup.has(input.dedupKey)) return false;
  inFlightDedupKeys.add(input.dedupKey);
  const nowMs = input.options?.nowMs ?? Date.now();

  try {
    if (!(await getBooleanSetting(input.settingKey))) return false;
    if ((await getWebhookConfig()).state !== "enabled") return false;
    if (canWrite) {
      const sentMap = await loadSentNotificationMap(nowMs);
      if (Object.hasOwn(sentMap, input.dedupKey)) {
        if (input.allowReadOnlyMemoryDedup) inMemoryAuthLockoutDedup.set(input.dedupKey, nowMs);
        return false;
      }
    }

    const result = await sendWebhookNotification(input.payload, {
      fetchImpl: input.options?.fetchImpl,
      retry: true,
      retryDelaysMs: input.options?.retryDelaysMs,
      logFailureActivity: true,
    });
    if (result.ok) {
      if (input.allowReadOnlyMemoryDedup) {
        inMemoryAuthLockoutDedup.set(input.dedupKey, nowMs);
        if (inMemoryAuthLockoutDedup.size > 256) {
          const oldest = inMemoryAuthLockoutDedup.keys().next().value;
          if (oldest) inMemoryAuthLockoutDedup.delete(oldest);
        }
      }
      if (canWrite) {
        await mergeSentNotificationKeys({ [input.dedupKey]: nowMs }, nowMs).catch(() => {});
      }
      return true;
    }
    return false;
  } catch (error) {
    logger.warn("Notifications", "Unexpected operational alert error", {
      event: input.payload.event,
      ...describeError(error),
    });
    return false;
  } finally {
    inFlightDedupKeys.delete(input.dedupKey);
  }
}

const SYNC_SOURCE_LABELS: Record<SyncFailureSource, string> = {
  catalogue: "Mediathek-Katalog",
  sonarr: "Sonarr",
  radarr: "Radarr",
};

/** Fire-and-forget alert for repeated background sync failures (>= 3 consecutive failures). */
export function notifySyncFailure(
  input: { source: SyncFailureSource; consecutiveFailures: number; error: string },
  options?: DeliveryTestOptions
): Promise<boolean> {
  if (input.consecutiveFailures < SYNC_FAILURE_ALERT_THRESHOLD) return Promise.resolve(false);
  const dayKey = new Date(options?.nowMs ?? Date.now()).toISOString().slice(0, 10);
  const label = SYNC_SOURCE_LABELS[input.source];
  const safeError = redactOperationalError(input.error) || "Unbekannter Fehler";
  return sendDeduplicatedAlert({
    settingKey: "notifications.onSyncFailed",
    dedupKey: `sync.failed:${input.source}@${dayKey}`,
    payload: {
      event: "sync.failed",
      title: `Sync-Störung: ${label}`,
      message: `${label}-Synchronisation ist ${input.consecutiveFailures}× in Folge fehlgeschlagen.\nUrsache: ${safeError}`,
      severity: "error",
      details: {
        source: input.source,
        consecutiveFailures: input.consecutiveFailures,
        error: safeError,
      },
    },
    options,
  });
}

const WORKER_ALERT_META: Record<
  WorkerAlertKind,
  { event: NotificationEvent; titlePrefix: string; severity: "warning" | "error" }
> = {
  lease_lost: {
    event: "worker.leaseLost",
    titlePrefix: "Worker-Lease verloren",
    severity: "error",
  },
  enrichment_degraded: {
    event: "worker.enrichmentDegraded",
    titlePrefix: "Enrichment-Störung",
    severity: "warning",
  },
  youtube_refresh_failed: {
    event: "youtube.refreshFailed",
    titlePrefix: "YouTube-Katalog-Refresh fehlgeschlagen",
    severity: "warning",
  },
};

/** Opt-in deduplicated alert for worker lease loss, enrichment degradation or YouTube scan errors. */
export function notifyWorkerAlert(
  input: { kind: WorkerAlertKind; source: string; error: string },
  options?: DeliveryTestOptions
): Promise<boolean> {
  const dayKey = new Date(options?.nowMs ?? Date.now()).toISOString().slice(0, 10);
  const meta = WORKER_ALERT_META[input.kind];
  const safeError = redactOperationalError(input.error) || "Unbekannter Betriebsfehler";
  return sendDeduplicatedAlert({
    settingKey: "notifications.onWorkerAlert",
    dedupKey: `${meta.event}:${input.source}@${dayKey}`,
    payload: {
      event: meta.event,
      title: `${meta.titlePrefix}: ${input.source}`,
      message: `Komponente: ${input.source}\nUrsache: ${safeError}`,
      severity: meta.severity,
      details: { kind: input.kind, source: input.source, error: safeError },
    },
    options,
  });
}

/** Opt-in deduplicated proactive low-disk-space alert triggered by the maintenance scheduler. */
export function notifyDiskLowSpace(
  input: {
    mount: "download" | "temp";
    freeBytes: number;
    totalBytes: number;
    thresholdMiB: number;
  },
  options?: DeliveryTestOptions
): Promise<boolean> {
  const dayKey = new Date(options?.nowMs ?? Date.now()).toISOString().slice(0, 10);
  const freeMiB = Math.max(0, Math.round(input.freeBytes / (1024 * 1024)));
  const totalGiB = Number((input.totalBytes / (1024 * 1024 * 1024)).toFixed(1));
  const mountLabel = input.mount === "temp" ? "Temp-Verzeichnis" : "Download-Verzeichnis";
  return sendDeduplicatedAlert({
    settingKey: "notifications.onDiskLow",
    dedupKey: `disk.lowSpace:${input.mount}@${dayKey}`,
    payload: {
      event: "disk.lowSpace",
      title: `Wenig Speicherplatz (${mountLabel})`,
      message: `Nur noch ${freeMiB} MiB frei (Schwellwert: ${input.thresholdMiB} MiB, Gesamt: ${totalGiB} GiB).`,
      severity: "warning",
      details: { mount: input.mount, freeMiB, thresholdMiB: input.thresholdMiB, totalGiB },
    },
    options,
  });
}

/** Opt-in deduplicated security alert on Web-UI login brute-force lockouts (HTTP 429). */
export function notifyAuthLockout(
  input: { clientKey: string; retryAfterSeconds: number },
  options?: DeliveryTestOptions
): Promise<boolean> {
  const hourKey = new Date(options?.nowMs ?? Date.now()).toISOString().slice(0, 13);
  const safeClient = redactOperationalError(input.clientKey).slice(0, 64) || "unknown";
  return sendDeduplicatedAlert({
    settingKey: "notifications.onAuthLockout",
    dedupKey: `auth.lockout:${safeClient}@${hourKey}`,
    allowReadOnlyMemoryDedup: true,
    payload: {
      event: "auth.lockout",
      title: "Web-UI Login-Sperre ausgelöst (HTTP 429)",
      message: `Client ${safeClient} wurde nach wiederholten Fehlversuchen für ${input.retryAfterSeconds}s gesperrt.`,
      severity: "warning",
      details: { client: safeClient, retryAfterSeconds: input.retryAfterSeconds },
    },
    options,
  });
}
