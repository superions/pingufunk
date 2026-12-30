import { isLinkLocalMetadataLiteral } from "./arr-base-url";
import { CredentialConfigurationError, externalCredential } from "./credential-settings";
import { safeFetch } from "./http-transport";
import { BlockedTargetError, type HostLookupFn } from "./ip-safety";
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

function parseWebhookUrl(raw: string): string | null {
  if (!raw || raw.length > 2048 || /[\r\n\0\s]/.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    // Reject embedded credentials; supply secrets via PINGUFUNK_WEBHOOK_TOKEN_FILE instead.
    if (parsed.username || parsed.password) return null;
    // Block cloud-metadata link-local literals while permitting LAN/Homelab webhook hosts.
    if (isLinkLocalMetadataLiteral(parsed.hostname)) return null;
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
    return await getEnumSetting("notifications.format");
  } catch {
    return "generic";
  }
}

/**
 * Deliver one webhook notification with strict SSRF boundaries:
 * - `redirect: "error"` refuses all 3xx redirects fail-closed.
 * - Strict 5 s timeout via AbortSignal.timeout.
 * - Never logs the target URL or bearer/Gotify/Telegram/Discord/Pushover secrets.
 */
export async function sendWebhookNotification(
  payload: NotificationPayload,
  options?: {
    format?: NotificationFormat;
    telegramChatId?: string;
    fetchImpl?: typeof fetch;
    lookupHost?: HostLookupFn;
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
    ? (options?.telegramChatId ?? (await getSetting("notifications.telegramChatId")) ?? "")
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
  try {
    const response = await safeFetch(
      config.url,
      {
        method: "POST",
        headers: request.headers,
        body: request.body,
        redirect: "error",
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      },
      {
        networkPolicy: "lan-no-metadata",
        fetchImpl: options?.fetchImpl,
        lookupHost: options?.lookupHost,
      }
    );
    // Drain/cancel unused response stream so Undici sockets are released immediately.
    await response.body?.cancel().catch(() => {});

    if (response.status >= 300 && response.status < 400) {
      return { ok: false, status: response.status, format, error: "Webhook redirect blocked" };
    }
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        format,
        error: `Webhook returned HTTP ${response.status}`,
      };
    }
    return { ok: true, status: response.status, format };
  } catch (error) {
    if (error instanceof BlockedTargetError) {
      return {
        ok: false,
        format,
        error: "Webhook target blocked (link-local metadata address)",
      };
    }
    const details = describeError(error);
    const isRedirectError =
      details.message?.toLowerCase().includes("redirect") ||
      (error instanceof TypeError &&
        String((error as { cause?: unknown }).cause ?? "")
          .toLowerCase()
          .includes("redirect"));
    return {
      ok: false,
      format,
      error: isRedirectError
        ? "Webhook redirect blocked"
        : redactText(details.message || "Webhook request failed"),
    };
  }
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
 * Fire-and-forget notification for a permanently failed download job.
 * Never throws and never affects download worker persistence.
 */
export async function notifyDownloadFailed(
  input: { title: string; category: string; error: string },
  fetchImpl?: typeof fetch
): Promise<boolean> {
  try {
    const enabled = await getBooleanSetting("notifications.onDownloadFailed");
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
