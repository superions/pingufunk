export const NOTIFICATION_FORMATS = [
  "generic",
  "ntfy",
  "gotify",
  "discord",
  "telegram",
  "pushover",
] as const;

export type NotificationFormat = (typeof NOTIFICATION_FORMATS)[number];

interface NotificationFormatMeta {
  readonly label: string;
  readonly hint: string;
  readonly requiresTelegramChatId: boolean;
  readonly requiresTokenPair: boolean;
}

/** Client-safe metadata for webhook notification formats (0 server/logger dependencies). */
export const NOTIFICATION_FORMAT_META: Readonly<
  Record<NotificationFormat, NotificationFormatMeta>
> = {
  generic: {
    label: "Generic JSON (Standard)",
    hint: "Generic JSON: Ziel-URL über PINGUFUNK_WEBHOOK_URL_FILE, optionales Bearer-Token über PINGUFUNK_WEBHOOK_TOKEN_FILE.",
    requiresTelegramChatId: false,
    requiresTokenPair: false,
  },
  ntfy: {
    label: "ntfy",
    hint: "ntfy: Topic-URL über PINGUFUNK_WEBHOOK_URL_FILE, optionales Bearer-Token über PINGUFUNK_WEBHOOK_TOKEN_FILE.",
    requiresTelegramChatId: false,
    requiresTokenPair: false,
  },
  gotify: {
    label: "Gotify",
    hint: "Gotify: Message-Endpoint über PINGUFUNK_WEBHOOK_URL_FILE, App-Token (X-Gotify-Key) über PINGUFUNK_WEBHOOK_TOKEN_FILE.",
    requiresTelegramChatId: false,
    requiresTokenPair: false,
  },
  discord: {
    label: "Discord",
    hint: "Discord: Vollständige Webhook-URL (https://discord.com/api/webhooks/...) über PINGUFUNK_WEBHOOK_URL_FILE setzen.",
    requiresTelegramChatId: false,
    requiresTokenPair: false,
  },
  telegram: {
    label: "Telegram",
    hint: "Telegram: Bot-API-URL (https://api.telegram.org/bot<TOKEN>/sendMessage) über PINGUFUNK_WEBHOOK_URL_FILE setzen und Chat-ID unten eintragen.",
    requiresTelegramChatId: true,
    requiresTokenPair: false,
  },
  pushover: {
    label: "Pushover",
    hint: "Pushover: Endpoint (https://api.pushover.net/1/messages.json) über PINGUFUNK_WEBHOOK_URL_FILE und <app_token>:<user_key> über PINGUFUNK_WEBHOOK_TOKEN_FILE setzen.",
    requiresTelegramChatId: false,
    requiresTokenPair: true,
  },
};

const TELEGRAM_CHAT_ID_PATTERN = /^-?\d{1,20}$|^@[A-Za-z0-9_]{5,64}$/;

export function isValidTelegramChatId(value: string | null | undefined): boolean {
  if (!value) return false;
  return TELEGRAM_CHAT_ID_PATTERN.test(value.trim());
}

export function isNotificationFormat(value: string): value is NotificationFormat {
  return Object.hasOwn(NOTIFICATION_FORMAT_META, value);
}
