import { redactText } from "./logger";

export type NotificationFormat = "generic" | "ntfy" | "gotify";

export interface NotificationPayload {
  event: "download.failed" | "inventory.expiring" | "sync.failed" | "notification.test";
  title: string;
  message: string;
  severity: "info" | "warning" | "error";
  details?: Record<string, string | number | boolean | null>;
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

/** Build the wire request (headers + serialized body) for generic JSON, ntfy, or Gotify. */
export function formatWebhookRequest(
  format: NotificationFormat,
  payload: NotificationPayload,
  token: string | null,
  timestamp = new Date().toISOString()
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
