import { randomUUID } from "node:crypto";
import { redactText } from "@/lib/logger";
import { emitActivityRecorded } from "@/lib/live-events";

export const ACTIVITY_LOG_CAPACITY = 100;

export type ActivityCategory = "search" | "download" | "sync" | "error";
export type ActivityOutcome = "ok" | "partial" | "error";

export interface ActivityEvent {
  id: string;
  timestamp: string;
  category: ActivityCategory;
  type: string;
  target: string;
  durationMs?: number;
  resultCount?: number;
  enrichmentStatus?: string;
  outcome: ActivityOutcome;
  errorCode?: string;
}

export interface ActivityEventInput {
  category: ActivityCategory;
  type: string;
  target: string;
  durationMs?: number;
  resultCount?: number;
  enrichmentStatus?: string;
  outcome: ActivityOutcome;
  errorCode?: string;
}

const globalState = globalThis as typeof globalThis & {
  __pingufunkActivityLog?: ActivityEvent[];
};

function buffer(): ActivityEvent[] {
  if (!globalState.__pingufunkActivityLog) {
    globalState.__pingufunkActivityLog = [];
  }
  return globalState.__pingufunkActivityLog;
}

function sanitizeField(value: string | undefined, maxLength = 200): string | undefined {
  if (value === undefined) return undefined;
  return redactText(value).trim().slice(0, maxLength);
}

/** Append one automatically redacted operational event to the bounded in-memory ring buffer. */
export function recordActivity(input: ActivityEventInput): ActivityEvent {
  const event: ActivityEvent = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    category: input.category,
    type: sanitizeField(input.type, 64) || "event",
    target: sanitizeField(input.target, 200) || "-",
    ...(input.durationMs !== undefined && Number.isFinite(input.durationMs)
      ? { durationMs: Math.max(0, Math.round(input.durationMs)) }
      : {}),
    ...(input.resultCount !== undefined && Number.isFinite(input.resultCount)
      ? { resultCount: Math.max(0, Math.round(input.resultCount)) }
      : {}),
    ...(input.enrichmentStatus
      ? { enrichmentStatus: sanitizeField(input.enrichmentStatus, 64) }
      : {}),
    outcome: input.outcome,
    ...(input.errorCode ? { errorCode: sanitizeField(input.errorCode, 96) } : {}),
  };

  const ring = buffer();
  ring.unshift(event);
  if (ring.length > ACTIVITY_LOG_CAPACITY) {
    ring.length = ACTIVITY_LOG_CAPACITY;
  }
  emitActivityRecorded(event);
  return event;
}

export function listActivities(options?: {
  filter?: "all" | "search" | "download" | "sync" | "error";
  limit?: number;
}): ActivityEvent[] {
  const filter = options?.filter ?? "all";
  const limit = Math.max(
    1,
    Math.min(ACTIVITY_LOG_CAPACITY, options?.limit ?? ACTIVITY_LOG_CAPACITY)
  );
  const ring = buffer();
  const filtered =
    filter === "all"
      ? ring
      : filter === "error"
        ? ring.filter((event) => event.category === "error" || event.outcome !== "ok")
        : ring.filter((event) => event.category === filter);
  return filtered.slice(0, limit).map((event) => ({ ...event }));
}

export function clearActivities(): void {
  buffer().length = 0;
}
