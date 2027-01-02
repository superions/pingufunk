import { CredentialConfigurationError, externalCredential } from "./credential-settings";
import { describeError, logger, redactText, registerRuntimeSecret } from "./logger";
import { loadSentNotificationMap, mergeSentNotificationKeys } from "./notification-dedup";
import { NOTIFICATION_FORMAT_META, type NotificationFormat } from "./notification-format-meta";
import {
  formatWebhookRequest,
  NotificationFormatError,
  parsePushoverCredentials,
  type NotificationPayload,
} from "./notification-formats";
import { getBooleanSetting, getEnumSetting, getSetting } from "./settings";
import { createProcessSingleton } from "./process-singleton";
import { writesEnabled } from "./write-gate";

export { formatWebhookRequest, type NotificationFormat, type NotificationPayload };
export type WebhookStatus = "present" | "missing" | "invalid";
export type SyncFailureSource = "catalogue" | "sonarr" | "radarr";
export const SYNC_FAILURE_ALERT_THRESHOLD = 3;

export interface ExpiringNotificationItem {
  /** Stable deduplication key (e.g. `series:12345` or `movie:67890`). */
  dedupKey: string;
  title: string;
  mediaType: "series" | "movie";
  availableUntil: string;
  remainingDays: number;
}

export type WebhookConfig =
  | { state: "disabled" }
  | { state: "misconfigured" }
  | { state: "enabled"; url: string; token: string | null };

const WEBHOOK_TIMEOUT_MS = 5_000;
const WEBHOOK_MAX_ATTEMPTS = 3;
const WEBHOOK_TOTAL_DEADLINE_MS = 12_000;
const DEFAULT_WEBHOOK_RETRY_DELAYS_MS = [300, 900] as const;
const OPERATIONAL_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
const OPERATIONAL_ALERT_FAILURE_BACKOFF_MS = 5 * 60 * 1000;

interface OperationalSettingsSnapshot {
  alertsEnabled: boolean | null;
  format: NotificationFormat;
  telegramChatId: string;
}

const operationalSnapshot = createProcessSingleton<OperationalSettingsSnapshot>(
  "notifications.operationalSettingsSnapshot",
  () => ({
    alertsEnabled: null,
    format: "generic",
    telegramChatId: "",
  })
);

function isRetryableWebhookStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function parseWebhookUrl(raw: string): string | null {
  if (!raw || raw.length > 2048 || /[\r\n\0\s]/.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    // Reject embedded credentials; supply secrets via PINGUFUNK_WEBHOOK_TOKEN_FILE instead.
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Resolve server-side webhook configuration from PINGUFUNK_WEBHOOK_URL[_FILE]
 * and optional PINGUFUNK_WEBHOOK_TOKEN[_FILE]. Invalid or conflicting secrets fail closed.
 */
export async function getWebhookConfig(): Promise<WebhookConfig> {
  try {
    const urlCred = await externalCredential("PINGUFUNK_WEBHOOK_URL");
    const tokenCred = await externalCredential("PINGUFUNK_WEBHOOK_TOKEN");
    if (!urlCred.configured || !urlCred.value) {
      // A dangling token without URL is treated as disabled (not broken) unless token itself failed to load.
      return { state: "disabled" };
    }
    const validatedUrl = parseWebhookUrl(urlCred.value);
    if (!validatedUrl) {
      return { state: "misconfigured" };
    }
    return {
      state: "enabled",
      url: validatedUrl,
      token: tokenCred.configured ? tokenCred.value : null,
    };
  } catch (error) {
    if (error instanceof CredentialConfigurationError) {
      return { state: "misconfigured" };
    }
    throw error;
  }
}

export async function getWebhookStatus(): Promise<WebhookStatus> {
  const config = await getWebhookConfig();
  if (config.state === "enabled") return "present";
  if (config.state === "misconfigured") return "invalid";
  return "missing";
}

async function resolveNotificationFormat(): Promise<NotificationFormat> {
  try {
    const format = await getEnumSetting("notifications.format");
    operationalSnapshot.format = format;
    return format;
  } catch {
    return operationalSnapshot.format;
  }
}

async function resolveTelegramChatId(explicit?: string): Promise<string> {
  if (explicit !== undefined) return explicit;
  try {
    const chatId = (await getSetting("notifications.telegramChatId")) ?? "";
    operationalSnapshot.telegramChatId = chatId;
    return chatId;
  } catch {
    return operationalSnapshot.telegramChatId;
  }
}

/**
 * Deliver one webhook notification with strict SSRF boundaries and bounded transient retries:
 * - `redirect: "error"` refuses all 3xx redirects fail-closed (never retried).
 * - Up to 3 attempts within a 12 s total deadline (per-attempt timeout <= 5 s), retrying only
 *   HTTP 429, 5xx, or transient network/timeout errors (never 4xx client errors).
 * - Never logs the target URL or bearer/Gotify/Telegram/Discord/Pushover secrets.
 */
export async function sendWebhookNotification(
  payload: NotificationPayload,
  options?: {
    format?: NotificationFormat;
    telegramChatId?: string;
    fetchImpl?: typeof fetch;
    retryDelaysMs?: readonly number[];
  }
): Promise<{ ok: boolean; status?: number; format: NotificationFormat; error?: string }> {
  const format = options?.format ?? (await resolveNotificationFormat());
  const config = await getWebhookConfig();
  if (config.state === "disabled") {
    return { ok: false, format, error: "Webhook is not configured" };
  }
  if (config.state === "misconfigured") {
    return { ok: false, format, error: "Webhook configuration is invalid" };
  }

  const formatMeta = NOTIFICATION_FORMAT_META[format];
  const telegramChatId = formatMeta.requiresTelegramChatId
    ? await resolveTelegramChatId(options?.telegramChatId)
    : undefined;

  let request: { headers: Record<string, string>; body: string };
  try {
    if (formatMeta.requiresTokenPair && config.token) {
      const creds = parsePushoverCredentials(config.token);
      if (creds) {
        registerRuntimeSecret(creds.token);
        registerRuntimeSecret(creds.user);
      }
    }
    request = formatWebhookRequest(format, payload, config.token, undefined, { telegramChatId });
  } catch (error) {
    if (error instanceof NotificationFormatError) {
      return { ok: false, format, error: error.message };
    }
    throw error;
  }
  const fetchFn = options?.fetchImpl ?? fetch;
  const retryDelays = options?.retryDelaysMs ?? DEFAULT_WEBHOOK_RETRY_DELAYS_MS;
  const deadlineAt = Date.now() + WEBHOOK_TOTAL_DEADLINE_MS;
  let lastResult: { ok: false; status?: number; format: NotificationFormat; error: string } = {
    ok: false,
    format,
    error: "Webhook request failed",
  };

  for (let attempt = 0; attempt < WEBHOOK_MAX_ATTEMPTS; attempt++) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      return lastResult;
    }
    const attemptTimeoutMs = Math.max(1, Math.min(WEBHOOK_TIMEOUT_MS, remainingMs));
    let retryable = false;

    try {
      const response = await fetchFn(config.url, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        redirect: "error",
        signal: AbortSignal.timeout(attemptTimeoutMs),
      });
      // Drain/cancel unused response stream so Undici sockets are released immediately.
      await response.body?.cancel().catch(() => {});

      if (response.status >= 300 && response.status < 400) {
        return { ok: false, status: response.status, format, error: "Webhook redirect blocked" };
      }
      if (response.ok) {
        return { ok: true, status: response.status, format };
      }
      lastResult = {
        ok: false,
        status: response.status,
        format,
        error: `Webhook returned HTTP ${response.status}`,
      };
      retryable = isRetryableWebhookStatus(response.status);
    } catch (error) {
      const details = describeError(error);
      const isRedirectError =
        details.message?.toLowerCase().includes("redirect") ||
        (error instanceof TypeError &&
          String((error as { cause?: unknown }).cause ?? "")
            .toLowerCase()
            .includes("redirect"));
      if (isRedirectError) {
        return { ok: false, format, error: "Webhook redirect blocked" };
      }
      lastResult = {
        ok: false,
        format,
        error: redactText(details.message || "Webhook request failed"),
      };
      retryable = true;
    }

    if (!retryable || attempt === WEBHOOK_MAX_ATTEMPTS - 1) {
      return lastResult;
    }
    const configuredDelay = retryDelays[attempt] ?? retryDelays[retryDelays.length - 1] ?? 0;
    const waitMs = Math.min(Math.max(0, configuredDelay), Math.max(0, deadlineAt - Date.now()));
    if (waitMs <= 0 && configuredDelay > 0) {
      return lastResult;
    }
    await sleepMs(waitMs);
  }

  return lastResult;
}

/** Send a test notification initiated manually from /settings. */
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
    { fetchImpl }
  );

  if (result.ok) {
    return {
      ok: true,
      status: result.status,
      format: result.format,
      message: `Test-Benachrichtigung erfolgreich gesendet (${result.format}, HTTP ${result.status ?? 200}).`,
    };
  }

  return {
    ok: false,
    status: result.status,
    format: result.format,
    message: result.error ?? "Webhook-Versand fehlgeschlagen",
  };
}

/**
 * Pre-warm the in-memory operational notification snapshot (`alertsEnabled`, `format`,
 * `telegramChatId`) at server boot and after settings writes so alerts like
 * `worker.lease_lost` still deliver during the very first database outage. Never throws.
 */
export async function warmNotificationSettingsSnapshot(): Promise<void> {
  try {
    await Promise.all([
      isOperationalAlertsEnabled(),
      resolveNotificationFormat(),
      resolveTelegramChatId(),
    ]);
  } catch {
    /* Best-effort warmup must never fail startup or settings saves. */
  }
}

/**
 * Fire-and-forget notification for a permanently failed download job.
 * Never throws and never affects download worker persistence.
 */
export async function notifyDownloadFailed(
  input: { title: string; category: string; error: string },
  fetchImpl?: typeof fetch
): Promise<boolean> {
  try {
    const enabled = await getBooleanSetting("notifications.onDownloadFailed");
    if (enabled) operationalSnapshot.alertsEnabled = true;
    if (!enabled) return false;
    const config = await getWebhookConfig();
    if (config.state !== "enabled") return false;

    const redactedError = redactText(input.error).slice(0, 300);
    const result = await sendWebhookNotification(
      {
        event: "download.failed",
        title: `Download fehlgeschlagen: ${input.title}`,
        message: `Kategorie: ${input.category}\nUrsache: ${redactedError}`,
        severity: "error",
        details: {
          title: input.title,
          category: input.category,
          error: redactedError,
        },
      },
      { fetchImpl }
    );
    if (!result.ok) {
      logger.warn("Notifications", "Download-failed webhook delivery failed", {
        format: result.format,
        status: result.status ?? null,
        reason: result.error ?? "unknown",
      });
    }
    return result.ok;
  } catch (error) {
    logger.warn("Notifications", "Unexpected error while sending download-failed webhook", {
      ...describeError(error),
    });
    return false;
  }
}

/**
 * Send deduplicated expiry warnings for monitored missing inventory items expiring soon.
 * Persists sent keys in Config["internal.notifications.sent"] (hidden from /api/settings & backup).
 * Strictly no-ops when PINGUFUNK_WRITES_ENABLED=0 or setting is disabled.
 */
export async function notifyExpiringSoonItems(
  items: ExpiringNotificationItem[],
  options?: { nowMs?: number; fetchImpl?: typeof fetch }
): Promise<{ sentCount: number; skippedDuplicates: number }> {
  try {
    if (!writesEnabled() || items.length === 0) {
      return { sentCount: 0, skippedDuplicates: 0 };
    }
    const enabled = await getBooleanSetting("notifications.onExpiringSoon");
    if (!enabled) return { sentCount: 0, skippedDuplicates: 0 };
    const config = await getWebhookConfig();
    if (config.state !== "enabled") return { sentCount: 0, skippedDuplicates: 0 };

    const nowMs = options?.nowMs ?? Date.now();
    const sentMap = await loadSentNotificationMap(nowMs);
    const newlySent: Record<string, number> = {};

    const unsent: Array<{ item: ExpiringNotificationItem; compositeKey: string }> = [];
    let skippedDuplicates = 0;
    for (const item of items) {
      const expiryDay = item.availableUntil.slice(0, 10);
      const compositeKey = `${item.dedupKey}@${expiryDay}`;
      if (Object.hasOwn(sentMap, compositeKey)) {
        skippedDuplicates += 1;
        continue;
      }
      unsent.push({ item, compositeKey });
    }

    if (unsent.length === 0) {
      return { sentCount: 0, skippedDuplicates };
    }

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
        { fetchImpl: options?.fetchImpl }
      );
      if (result.ok) {
        newlySent[compositeKey] = nowMs;
        sentCount += 1;
      } else {
        logger.warn("Notifications", "Expiring-soon webhook delivery failed", {
          format: result.format,
          status: result.status ?? null,
          reason: result.error ?? "unknown",
        });
      }
    }

    if (sentCount > 0) {
      await mergeSentNotificationKeys(newlySent, nowMs);
    }

    return { sentCount, skippedDuplicates };
  } catch (error) {
    logger.warn("Notifications", "Unexpected error while sending expiry notifications", {
      ...describeError(error),
    });
    return { sentCount: 0, skippedDuplicates: 0 };
  }
}

const SYNC_SOURCE_LABELS: Record<SyncFailureSource, string> = {
  catalogue: "Mediathek-Katalog",
  sonarr: "Sonarr",
  radarr: "Radarr",
};

const inFlightSyncFailureKeys = createProcessSingleton(
  "notifications.inFlightSyncFailureKeys",
  () => new Set<string>()
);

function redactSyncError(raw: string): string {
  return redactText(raw)
    .replace(/\bhttps?:\/\/\S+/gi, "[url-redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

/**
 * Fire-and-forget alert for repeated background sync failures (>= 3 consecutive failures).
 * Deduplicated per source and UTC calendar day in Config["internal.notifications.sent"].
 * Never throws and never includes raw URLs or API keys in the webhook payload.
 */
export async function notifySyncFailure(
  input: { source: SyncFailureSource; consecutiveFailures: number; error: string },
  options?: { nowMs?: number; fetchImpl?: typeof fetch }
): Promise<boolean> {
  if (!writesEnabled()) return false;
  if (input.consecutiveFailures < SYNC_FAILURE_ALERT_THRESHOLD) return false;

  const nowMs = options?.nowMs ?? Date.now();
  const dayKey = new Date(nowMs).toISOString().slice(0, 10);
  const dedupKey = `sync.failed:${input.source}@${dayKey}`;
  // Claim synchronously before the first await so rapid consecutive fire-and-forget
  // sync failures cannot race past the persisted Config dedup check.
  if (inFlightSyncFailureKeys.has(dedupKey)) return false;
  inFlightSyncFailureKeys.add(dedupKey);

  try {
    const enabled = await getBooleanSetting("notifications.onSyncFailed");
    if (enabled) operationalSnapshot.alertsEnabled = true;
    if (!enabled) return false;
    const config = await getWebhookConfig();
    if (config.state !== "enabled") return false;

    const sentMap = await loadSentNotificationMap(nowMs);
    if (Object.hasOwn(sentMap, dedupKey)) {
      return false;
    }

    const label = SYNC_SOURCE_LABELS[input.source];
    const safeError = redactSyncError(input.error) || "Unbekannter Fehler";
    const result = await sendWebhookNotification(
      {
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
      { fetchImpl: options?.fetchImpl }
    );

    if (result.ok) {
      await mergeSentNotificationKeys({ [dedupKey]: nowMs }, nowMs);
      return true;
    }

    logger.warn("Notifications", "Sync-failed webhook delivery failed", {
      source: input.source,
      format: result.format,
      status: result.status ?? null,
      reason: result.error ?? "unknown",
    });
    return false;
  } catch (error) {
    logger.warn("Notifications", "Unexpected error while sending sync-failed webhook", {
      source: input.source,
      ...describeError(error),
    });
    return false;
  } finally {
    inFlightSyncFailureKeys.delete(dedupKey);
  }
}

const operationalAlertNextAllowed = createProcessSingleton(
  "notifications.operationalAlertNextAllowed",
  () => new Map<string, number>()
);
const inFlightOperationalAlerts = createProcessSingleton(
  "notifications.inFlightOperationalAlerts",
  () => new Set<string>()
);

async function isOperationalAlertsEnabled(): Promise<boolean> {
  try {
    const [onDownloadFailed, onSyncFailed] = await Promise.all([
      getBooleanSetting("notifications.onDownloadFailed"),
      getBooleanSetting("notifications.onSyncFailed"),
    ]);
    const enabled = onDownloadFailed || onSyncFailed;
    operationalSnapshot.alertsEnabled = enabled;
    return enabled;
  } catch {
    // Preserve last-known opt-in state during DB outages (e.g. worker lease loss).
    return operationalSnapshot.alertsEnabled === true;
  }
}

/**
 * Fire-and-forget notification for a completed download job (opt-in via `notifications.onDownloadCompleted`).
 * Never throws and never affects worker completion.
 */
export async function notifyDownloadCompleted(
  input: { title: string; category: string; sizeBytes: number; durationSec: number },
  options?: { fetchImpl?: typeof fetch; retryDelaysMs?: readonly number[] }
): Promise<boolean> {
  try {
    const enabled = await getBooleanSetting("notifications.onDownloadCompleted");
    if (!enabled) return false;
    const config = await getWebhookConfig();
    if (config.state !== "enabled") return false;

    const sizeMiB = Math.max(0, Math.round(input.sizeBytes / (1024 * 1024)));
    const durationSec = Math.max(0, Math.trunc(input.durationSec));
    const result = await sendWebhookNotification(
      {
        event: "download.completed",
        title: `Download abgeschlossen: ${input.title}`,
        message: `Kategorie: ${input.category}\nGröße: ${sizeMiB} MiB (${durationSec} s)`,
        severity: "info",
        details: {
          title: input.title,
          category: input.category,
          sizeMiB,
          durationSec,
        },
      },
      { fetchImpl: options?.fetchImpl, retryDelaysMs: options?.retryDelaysMs }
    );
    if (!result.ok) {
      logger.warn("Notifications", "Download-completed webhook delivery failed", {
        format: result.format,
        status: result.status ?? null,
        reason: result.error ?? "unknown",
      });
    }
    return result.ok;
  } catch (error) {
    logger.warn("Notifications", "Unexpected error while sending download-completed webhook", {
      ...describeError(error),
    });
    return false;
  }
}

/**
 * Fire-and-forget alert when exclusive worker lease ownership is lost unexpectedly.
 * Uses in-process deduplication + cooldown (zero DB writes during lease loss). Never throws.
 */
export async function notifyWorkerLeaseLost(options?: {
  nowMs?: number;
  fetchImpl?: typeof fetch;
  retryDelaysMs?: readonly number[];
}): Promise<boolean> {
  const alertKey = "worker.lease_lost";
  const nowMs = options?.nowMs ?? Date.now();
  if (
    inFlightOperationalAlerts.has(alertKey) ||
    nowMs < (operationalAlertNextAllowed.get(alertKey) ?? 0)
  ) {
    return false;
  }
  inFlightOperationalAlerts.add(alertKey);
  try {
    const config = await getWebhookConfig();
    if (config.state !== "enabled") return false;
    if (!(await isOperationalAlertsEnabled())) return false;

    const result = await sendWebhookNotification(
      {
        event: "worker.lease_lost",
        title: "Worker-Lease verloren",
        message:
          "Der exklusive Datenbank-Worker-Lease wurde verloren. Laufende Transfers wurden sicher abgebrochen.",
        severity: "error",
        details: { event: "worker.lease_lost" },
      },
      { fetchImpl: options?.fetchImpl, retryDelaysMs: options?.retryDelaysMs }
    );
    if (result.ok) {
      operationalAlertNextAllowed.set(alertKey, nowMs + OPERATIONAL_ALERT_COOLDOWN_MS);
    } else {
      operationalAlertNextAllowed.set(alertKey, nowMs + OPERATIONAL_ALERT_FAILURE_BACKOFF_MS);
      logger.warn("Notifications", "Worker-lease-lost webhook delivery failed", {
        format: result.format,
        status: result.status ?? null,
        reason: result.error ?? "unknown",
      });
    }
    return result.ok;
  } catch (error) {
    operationalAlertNextAllowed.set(alertKey, nowMs + OPERATIONAL_ALERT_FAILURE_BACKOFF_MS);
    logger.warn("Notifications", "Unexpected error while sending worker-lease-lost webhook", {
      ...describeError(error),
    });
    return false;
  } finally {
    inFlightOperationalAlerts.delete(alertKey);
  }
}

/**
 * Fire-and-forget alert when startup recovery reconciles interrupted jobs
 * (marking them failed by default, or auto-requeuing once when opted in).
 * Never throws and never blocks worker startup.
 */
export async function notifyRestartRecovery(
  input: { count: number; requeued?: number; failed?: number },
  options?: { fetchImpl?: typeof fetch; retryDelaysMs?: readonly number[] }
): Promise<boolean> {
  if (!Number.isSafeInteger(input.count) || input.count <= 0) return false;
  try {
    const config = await getWebhookConfig();
    if (config.state !== "enabled") return false;
    if (!(await isOperationalAlertsEnabled())) return false;

    const requeued =
      typeof input.requeued === "number" &&
      Number.isSafeInteger(input.requeued) &&
      input.requeued > 0
        ? input.requeued
        : 0;
    const failed =
      typeof input.failed === "number" && Number.isSafeInteger(input.failed) && input.failed >= 0
        ? input.failed
        : Math.max(0, input.count - requeued);
    const message =
      requeued > 0 && failed === 0
        ? `${requeued} unterbrochene Download-Aufträge wurden beim Neustart automatisch neu eingereiht.`
        : requeued > 0
          ? `${requeued} unterbrochene Download-Aufträge wurden beim Neustart automatisch neu eingereiht, ${failed} als fehlgeschlagen markiert.`
          : `${input.count} laufende Download-Aufträge wurden beim Neustart als fehlgeschlagen markiert und können explizit neu gestartet werden.`;

    const result = await sendWebhookNotification(
      {
        event: "worker.restart_recovery",
        title: `Neustart-Recovery: ${input.count} unterbrochene Jobs`,
        message,
        severity: "warning",
        details: {
          interruptedCount: input.count,
          ...(requeued > 0 || input.requeued !== undefined ? { requeuedCount: requeued } : {}),
          ...(requeued > 0 || input.failed !== undefined ? { failedCount: failed } : {}),
        },
      },
      { fetchImpl: options?.fetchImpl, retryDelaysMs: options?.retryDelaysMs }
    );
    if (!result.ok) {
      logger.warn("Notifications", "Restart-recovery webhook delivery failed", {
        format: result.format,
        status: result.status ?? null,
        reason: result.error ?? "unknown",
      });
    }
    return result.ok;
  } catch (error) {
    logger.warn("Notifications", "Unexpected error while sending restart-recovery webhook", {
      ...describeError(error),
    });
    return false;
  }
}

/**
 * Fire-and-forget alert when pre-transfer disk-space checks reject a job for low free space.
 * Uses in-process deduplication + cooldown/backoff (zero DB writes on full disk). Never throws.
 */
export async function notifyLowDiskSpace(
  input: { freeBytes: number; requiredBytes: number },
  options?: { nowMs?: number; fetchImpl?: typeof fetch; retryDelaysMs?: readonly number[] }
): Promise<boolean> {
  const alertKey = "system.low_disk";
  const nowMs = options?.nowMs ?? Date.now();
  if (
    inFlightOperationalAlerts.has(alertKey) ||
    nowMs < (operationalAlertNextAllowed.get(alertKey) ?? 0)
  ) {
    return false;
  }
  inFlightOperationalAlerts.add(alertKey);
  try {
    const config = await getWebhookConfig();
    if (config.state !== "enabled") return false;
    if (!(await isOperationalAlertsEnabled())) return false;

    const freeMiB = Math.max(0, Math.floor(input.freeBytes / (1024 * 1024)));
    const requiredMiB = Math.max(0, Math.ceil(input.requiredBytes / (1024 * 1024)));
    const result = await sendWebhookNotification(
      {
        event: "system.low_disk",
        title: "Wenig freier Speicherplatz für Downloads",
        message: `Download abgelehnt: nur ${freeMiB} MiB frei, benötigt mindestens ${requiredMiB} MiB inkl. Sicherheitsreserve.`,
        severity: "error",
        details: { freeMiB, requiredMiB },
      },
      { fetchImpl: options?.fetchImpl, retryDelaysMs: options?.retryDelaysMs }
    );
    if (result.ok) {
      operationalAlertNextAllowed.set(alertKey, nowMs + OPERATIONAL_ALERT_COOLDOWN_MS);
    } else {
      operationalAlertNextAllowed.set(alertKey, nowMs + OPERATIONAL_ALERT_FAILURE_BACKOFF_MS);
      logger.warn("Notifications", "Low-disk webhook delivery failed", {
        format: result.format,
        status: result.status ?? null,
        reason: result.error ?? "unknown",
      });
    }
    return result.ok;
  } catch (error) {
    operationalAlertNextAllowed.set(alertKey, nowMs + OPERATIONAL_ALERT_FAILURE_BACKOFF_MS);
    logger.warn("Notifications", "Unexpected error while sending low-disk webhook", {
      ...describeError(error),
    });
    return false;
  } finally {
    inFlightOperationalAlerts.delete(alertKey);
  }
}
