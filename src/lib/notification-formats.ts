import { redactText } from "./logger";

export const NOTIFICATION_FORMATS = [
  "generic",
  "ntfy",
  "gotify",
  "discord",
  "telegram",
  "pushover",
] as const;

export type NotificationFormat = (typeof NOTIFICATION_FORMATS)[number];

export interface NotificationPayload {
  event: "download.failed" | "inventory.expiring" | "sync.failed" | "notification.test";
  title: string;
  message: string;
  severity: "info" | "warning" | "error";
  details?: Record<string, string | number | boolean | null>;
}

export interface WebhookFormatOptions {
  telegramChatId?: string | null;
}

export class NotificationFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotificationFormatError";
  }
}

const TELEGRAM_CHAT_ID_PATTERN = /^-?\d{1,20}$|^@[A-Za-z0-9_]{5,64}$/;
const PUSHOVER_PAIR_PATTERN = /^([A-Za-z0-9_-]{8,64}):([A-Za-z0-9_-]{8,64})$/;

export function isValidTelegramChatId(value: string | null | undefined): boolean {
  if (!value) return false;
  return TELEGRAM_CHAT_ID_PATTERN.test(value.trim());
}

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

/** Build the wire request (headers + serialized body) for all supported webhook presets. */
export function formatWebhookRequest(
  format: NotificationFormat,
  payload: NotificationPayload,
  token: string | null,
  timestamp = new Date().toISOString(),
  options?: WebhookFormatOptions
): { headers: Record<string, string>; body: string } {
  const safeTitle = redactText(payload.title);
  const safeMessage = redactText(payload.message);
  const safeDetails = redactDetails(payload.details);

  if (format === "ntfy") {
    const priority =
      payload.severity === "error" ? "high" : payload.severity === "warning" ? "default" : "low";
    const tags =
      payload.event === "download.failed"
        ? "warning,pingufunk"
        : payload.event === "sync.failed"
          ? "rotating_light,pingufunk"
          : payload.event === "inventory.expiring"
            ? "hourglass,pingufunk"
            : "white_check_mark,pingufunk";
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
  }

  if (format === "gotify") {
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
  }

  if (format === "discord") {
    const color =
      payload.severity === "error"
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
  }

  if (format === "telegram") {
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
  }

  if (format === "pushover") {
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
  }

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
}
