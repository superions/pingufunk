import type { LiveActivityEvent } from "@/lib/live-events";

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

function csvEscape(raw: string | number | undefined): string {
  if (raw === undefined || raw === null) return "";
  const str = String(raw);
  const safe = FORMULA_PREFIX.test(str) ? `'${str}` : str;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/** Build a sanitized JSON payload from already server-redacted activity events (0 secrets). */
export function buildActivityExportJson(events: readonly LiveActivityEvent[]): string {
  const sanitized = events.map((e) => ({
    id: e.id,
    timestamp: e.timestamp,
    category: e.category,
    type: e.type,
    target: e.target,
    outcome: e.outcome,
    ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
    ...(e.resultCount !== undefined ? { resultCount: e.resultCount } : {}),
    ...(e.enrichmentStatus ? { enrichmentStatus: e.enrichmentStatus } : {}),
    ...(e.errorCode ? { errorCode: e.errorCode } : {}),
    ...(e.detail ? { detail: e.detail } : {}),
    ...(e.releaseSample?.length ? { releaseSample: e.releaseSample } : {}),
  }));
  return JSON.stringify(
    { exportedAt: new Date().toISOString(), count: sanitized.length, events: sanitized },
    null,
    2
  );
}

/** Build an RFC-4180 CSV export with formula-injection neutralization from server-redacted events. */
export function buildActivityExportCsv(events: readonly LiveActivityEvent[]): string {
  const headers = [
    "timestamp",
    "category",
    "type",
    "target",
    "outcome",
    "durationMs",
    "resultCount",
    "enrichmentStatus",
    "errorCode",
    "detail",
    "releaseSample",
  ];
  const rows = events.map((e) =>
    [
      csvEscape(e.timestamp),
      csvEscape(e.category),
      csvEscape(e.type),
      csvEscape(e.target),
      csvEscape(e.outcome),
      csvEscape(e.durationMs),
      csvEscape(e.resultCount),
      csvEscape(e.enrichmentStatus),
      csvEscape(e.errorCode),
      csvEscape(e.detail),
      csvEscape(e.releaseSample?.join(" | ")),
    ].join(",")
  );
  return [headers.join(","), ...rows].join("\r\n");
}

/** Trigger a client-side Blob download for JSON/CSV diagnostic exports. */
export function downloadExportBlob(content: string, mimeType: string, filename: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}
