import { PingufunkError } from "./errors";
import { redactText } from "./logger";
import { isValidTelegramChatId, type NotificationFormat } from "./notification-format-meta";

export type NotificationEvent =
  | "download.completed"
  | "download.failed"
  | "inventory.expiring"
  | "sync.failed"
  | "worker.leaseLost"
  | "worker.enrichmentDegraded"
  | "youtube.refreshFailed"
  | "disk.lowSpace"
  | "auth.lockout"
  | "notification.test";

export interface NotificationPayload {
  event: NotificationEvent;
  title: string;
  message: string;
  severity: "info" | "warning" | "error";
  details?: Record<string, string | number | boolean | null>;
}

const NTFY_EVENT_TAGS: Readonly<Record<NotificationEvent, string>> = {
  "download.completed": "white_check_mark,pingufunk",
  "download.failed": "warning,pingufunk",
  "inventory.expiring": "hourglass,pingufunk",
  "sync.failed": "rotating_light,pingufunk",
  "worker.leaseLost": "rotating_light,pingufunk",
  "worker.enrichmentDegraded": "warning,pingufunk",
  "youtube.refreshFailed": "tv,warning,pingufunk",
  "disk.lowSpace": "floppy_disk,warning,pingufunk",
  "auth.lockout": "lock,rotating_light,pingufunk",
  "notification.test": "white_check_mark,pingufunk",
};

interface WebhookFormatOptions {
  telegramChatId?: string | null;
}

interface FormattedWebhookRequest {
  headers: Record<string, string>;
  body: string;
}

interface RedactedWebhookInput {
  payload: NotificationPayload;
  safeTitle: string;
  safeMessage: string;
  safeDetails: Record<string, string | number | boolean | null>;
  token: string | null;
  timestamp: string;
  options?: WebhookFormatOptions;
}

type WebhookFormatter = (input: RedactedWebhookInput) => FormattedWebhookRequest;

export class NotificationFormatError extends PingufunkError {
  constructor(message: string) {
    super(message, { code: "NOTIFICATION_FORMAT_ERROR", httpStatus: 400 });
  }
}

const PUSHOVER_PAIR_PATTERN = /^([A-Za-z0-9_-]{8,64}):([A-Za-z0-9_-]{8,64})$/;

export function parsePushoverCredentials(
  token: string | null | undefined
): { token: string; user: string } | null {
  if (!token) return null;
  const match = PUSHOVER_PAIR_PATTERN.exec(token.trim());
  if (!match) return null;
  return { token: match[1], user: match[2] };
}

function sanitizeHeaderValue(value: string): string {
  // HTTP headers must not contain CR/LF or non-ASCII characters (ntfy Title header compatibility).
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function redactDetails(
  details?: Record<string, string | number | boolean | null>
): Record<string, string | number | boolean | null> {
  if (!details) return {};
  return Object.fromEntries(
    Object.entries(details).map(([key, value]) => [
      key,
      typeof value === "string" ? redactText(value) : value,
    ])
  );
}

/** Declarative wire-format registry covering every supported NotificationFormat. */
export const NOTIFICATION_FORMAT_REGISTRY: Readonly<Record<NotificationFormat, WebhookFormatter>> =
  {
    generic({ payload, safeTitle, safeMessage, safeDetails, token, timestamp }) {
      return {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          source: "pingufunk",
          event: payload.event,
          severity: payload.severity,
          title: safeTitle,
          message: safeMessage,
          timestamp,
          details: safeDetails,
        }),
      };
    },
    ntfy({ payload, safeTitle, safeMessage, token }) {
      const priority =
        payload.severity === "error" ? "high" : payload.severity === "warning" ? "default" : "low";
      const tags = NTFY_EVENT_TAGS[payload.event];
      return {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          Title: sanitizeHeaderValue(safeTitle) || "Pingufunk",
          Priority: priority,
          Tags: tags,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: safeMessage,
      };
    },
    gotify({ payload, safeTitle, safeMessage, safeDetails, token, timestamp }) {
      const priority = payload.severity === "error" ? 8 : payload.severity === "warning" ? 5 : 3;
      return {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          ...(token ? { "X-Gotify-Key": token } : {}),
        },
        body: JSON.stringify({
          title: safeTitle,
          message: safeMessage,
          priority,
          extras: {
            pingufunk: {
              event: payload.event,
              severity: payload.severity,
              timestamp,
              ...safeDetails,
            },
          },
        }),
      };
    },
    discord({ payload, safeTitle, safeMessage, safeDetails, timestamp }) {
      const color =
        payload.event === "download.completed"
          ? 0x16a34a
          : payload.severity === "error"
            ? 0xdc2626
            : payload.severity === "warning"
              ? 0xd97706
              : 0x2563eb;
      const fields = Object.entries(safeDetails)
        .filter(([, value]) => value !== null && String(value).trim().length > 0)
        .slice(0, 10)
        .map(([name, value]) => ({
          name: name.slice(0, 256),
          value: String(value).slice(0, 1024),
          inline: true,
        }));
      return {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          embeds: [
            {
              title: safeTitle.slice(0, 256),
              description: safeMessage.slice(0, 4096),
              color,
              timestamp,
              footer: { text: `Pingufunk • ${payload.event}` },
              ...(fields.length > 0 ? { fields } : {}),
            },
          ],
        }),
      };
    },
    telegram({ safeTitle, safeMessage, options }) {
      const chatId = options?.telegramChatId?.trim() ?? "";
      if (!isValidTelegramChatId(chatId)) {
        throw new NotificationFormatError("Telegram Chat-ID fehlt oder ist ungültig.");
      }
      const text = `${safeTitle}\n\n${safeMessage}`.slice(0, 4096);
      return {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          disable_web_page_preview: true,
        }),
      };
    },
    pushover({ payload, safeTitle, safeMessage, token, timestamp }) {
      const creds = parsePushoverCredentials(token);
      if (!creds) {
        throw new NotificationFormatError(
          "Pushover-Zugangsdaten fehlen oder sind ungültig (erwartet <app_token>:<user_key> in PINGUFUNK_WEBHOOK_TOKEN_FILE)."
        );
      }
      const priority = payload.severity === "error" ? 1 : payload.severity === "warning" ? 0 : -1;
      const unixSeconds = Math.floor(Date.parse(timestamp) / 1000);
      return {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          token: creds.token,
          user: creds.user,
          title: safeTitle.slice(0, 250),
          message: safeMessage.slice(0, 1024),
          priority,
          ...(Number.isFinite(unixSeconds) && unixSeconds > 0 ? { timestamp: unixSeconds } : {}),
        }),
      };
    },
  };

/** Build the wire request (headers + serialized body) for all supported webhook presets. */
export function formatWebhookRequest(
  format: NotificationFormat,
  payload: NotificationPayload,
  token: string | null,
  timestamp = new Date().toISOString(),
  options?: WebhookFormatOptions
): FormattedWebhookRequest {
  const formatter = NOTIFICATION_FORMAT_REGISTRY[format];
  return formatter({
    payload,
    safeTitle: redactText(payload.title),
    safeMessage: redactText(payload.message),
    safeDetails: redactDetails(payload.details),
    token,
    timestamp,
    options,
  });
}
