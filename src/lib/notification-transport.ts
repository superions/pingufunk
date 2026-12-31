import { recordActivity } from "./activity-log";
import { isLinkLocalMetadataLiteral } from "./arr-base-url";
import { CredentialConfigurationError, externalCredential } from "./credential-settings";
import { safeFetch } from "./http-transport";
import { BlockedTargetError, type HostLookupFn } from "./ip-safety";
import { describeError, redactText, registerRuntimeSecret } from "./logger";
import { NOTIFICATION_FORMAT_META, type NotificationFormat } from "./notification-format-meta";
import {
  formatWebhookRequest,
  NotificationFormatError,
  parsePushoverCredentials,
  type NotificationPayload,
} from "./notification-formats";
import { getEnumSetting, getSetting } from "./settings";

type WebhookStatus = "present" | "missing" | "invalid";

type WebhookConfig =
  | { state: "disabled" }
  | { state: "misconfigured" }
  | { state: "enabled"; url: string; token: string | null };

const WEBHOOK_TIMEOUT_MS = 5_000;
/** Bounded retry schedule (3 retries: 2 s, 8 s, 20 s) for transient network / 5xx / 429 failures. */
export const WEBHOOK_RETRY_BACKOFFS_MS: readonly number[] = [2_000, 8_000, 20_000];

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

function isRetryableStatus(status: number | undefined): boolean {
  return status === 429 || (status !== undefined && status >= 500 && status < 600);
}

function delayUnref(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

export interface WebhookSendOptions {
  format?: NotificationFormat;
  telegramChatId?: string;
  fetchImpl?: typeof fetch;
  lookupHost?: HostLookupFn;
  /** Enable bounded transient retries (2 s, 8 s, 20 s). Default `false` for interactive test calls. */
  retry?: boolean;
  /** Optional custom backoff delays in ms (intended for deterministic unit tests). */
  retryDelaysMs?: readonly number[];
  /** Record permanent delivery failures in the redacted operational activity log. */
  logFailureActivity?: boolean;
}

export interface WebhookSendResult {
  ok: boolean;
  status?: number;
  format: NotificationFormat;
  attempts?: number;
  error?: string;
}

async function deliverSingleAttempt(
  url: string,
  request: { headers: Record<string, string>; body: string },
  format: NotificationFormat,
  options?: Pick<WebhookSendOptions, "fetchImpl" | "lookupHost">
): Promise<{ result: WebhookSendResult; retryable: boolean }> {
  try {
    const response = await safeFetch(
      url,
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
      return {
        result: { ok: false, status: response.status, format, error: "Webhook redirect blocked" },
        retryable: false,
      };
    }
    if (!response.ok) {
      return {
        result: {
          ok: false,
          status: response.status,
          format,
          error: `Webhook returned HTTP ${response.status}`,
        },
        retryable: isRetryableStatus(response.status),
      };
    }
    return { result: { ok: true, status: response.status, format }, retryable: false };
  } catch (error) {
    if (error instanceof BlockedTargetError) {
      return {
        result: {
          ok: false,
          format,
          error: "Webhook target blocked (link-local metadata address)",
        },
        retryable: false,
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
      result: {
        ok: false,
        format,
        error: isRedirectError
          ? "Webhook redirect blocked"
          : redactText(details.message || "Webhook request failed"),
      },
      retryable: !isRedirectError,
    };
  }
}

/**
 * Deliver one webhook notification with strict SSRF boundaries (`redirect: "error"`, 5 s timeout,
 * `lan-no-metadata`) and optional bounded backoff retries for transient 5xx / 429 / network errors.
 */
export async function sendWebhookNotification(
  payload: NotificationPayload,
  options?: WebhookSendOptions
): Promise<WebhookSendResult> {
  const format = options?.format ?? (await resolveNotificationFormat());
  const config = await getWebhookConfig();
  if (config.state === "disabled") {
    return { ok: false, format, attempts: 0, error: "Webhook is not configured" };
  }
  if (config.state === "misconfigured") {
    return { ok: false, format, attempts: 0, error: "Webhook configuration is invalid" };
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
      return { ok: false, format, attempts: 0, error: error.message };
    }
    throw error;
  }

  const backoffs = options?.retry ? (options.retryDelaysMs ?? WEBHOOK_RETRY_BACKOFFS_MS) : [];
  let attempts = 0;
  let lastResult: WebhookSendResult = { ok: false, format, error: "Webhook request failed" };

  for (let index = 0; index <= backoffs.length; index += 1) {
    attempts += 1;
    const outcome = await deliverSingleAttempt(config.url, request, format, options);
    lastResult = { ...outcome.result, attempts };
    if (outcome.result.ok || !outcome.retryable || index === backoffs.length) {
      break;
    }
    await delayUnref(backoffs[index]);
  }

  if (!lastResult.ok && options?.logFailureActivity) {
    recordActivity({
      category: "error",
      type: "webhook.delivery_failed",
      target: payload.event,
      outcome: "error",
      errorCode: lastResult.status ? `HTTP_${lastResult.status}` : "WEBHOOK_ERROR",
      detail: redactText(`${format}: ${lastResult.error ?? "Zustellung fehlgeschlagen"}`).slice(
        0,
        240
      ),
    });
  }

  return lastResult;
}
