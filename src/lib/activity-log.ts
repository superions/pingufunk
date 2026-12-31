import { randomUUID } from "node:crypto";
import { redactText } from "@/lib/logger";
import { emitActivityRecorded } from "@/lib/live-events";
import { createProcessSingleton } from "@/lib/process-singleton";

export const ACTIVITY_LOG_CAPACITY = 100;
export const ACTIVITY_DETAIL_MAX_LENGTH = 240;
export const ACTIVITY_RELEASE_SAMPLE_LIMIT = 3;
export const ACTIVITY_RELEASE_TITLE_MAX_LENGTH = 160;

const URL_PATTERN =
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+|(?:^|(?<=[\s"'(<]))\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:\/[^\s"'<>]*)?/gi;
const QUERY_STRING_PATTERN = /\?[A-Za-z0-9_.-]+=[^\s"'<>]*/g;
const INLINE_SECRET_PARAM_PATTERN =
  /(?:^|(?<=[\s"'(<,]))(?:[&;]?)(?:x-)?(?:api[_-]?key|access[_-]?token|token|sig|signature|auth|key|secret|password|passwd)=[^\s"'<>]*|[&;](?:x-)?(?:api[_-]?key|access[_-]?token|token|sig|signature|auth|key|secret|password|passwd)=[^\s"'<>]*/gi;

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      (code >= 0x7f && code <= 0x9f)
    ) {
      continue;
    }
    out += value[i];
  }
  return out;
}

export type ActivityCategory = "search" | "download" | "sync" | "error";
export type ActivityOutcome = "ok" | "partial" | "error";
export type ActivityFilter = "all" | "search" | "download" | "sync" | "error";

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
  detail?: string;
  releaseSample?: string[];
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
  detail?: string;
  releaseSample?: readonly string[];
}

export type ActivityPersistenceSink = (event: ActivityEvent) => void;

function buffer(): ActivityEvent[] {
  return createProcessSingleton<ActivityEvent[]>("activityLog", () => []);
}

function sinkHolder(): { sink: ActivityPersistenceSink | null } {
  return createProcessSingleton<{ sink: ActivityPersistenceSink | null }>(
    "activityLogSink",
    () => ({
      sink: null,
    })
  );
}

/**
 * Register (or clear) an optional async persistence sink (owned by `src/server/activity-store.ts`).
 * Keeps `activity-log.ts` strictly DB-free and synchronous for pure unit tests.
 */
export function registerActivityPersistenceSink(sink: ActivityPersistenceSink | null): void {
  sinkHolder().sink = sink;
}

export function hasActivityPersistenceSink(): boolean {
  return sinkHolder().sink !== null;
}

function sanitizeField(value: string | undefined, maxLength = 200): string | undefined {
  if (value === undefined) return undefined;
  return redactText(value).trim().slice(0, maxLength);
}

/**
 * Redact first (before truncation so partial secrets cannot survive a slice boundary),
 * strip control characters, scheme/protocol-relative URLs and query strings, collapse
 * whitespace and re-redact before enforcing the 240-character cap.
 */
function sanitizeDetail(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const stripped = stripControlChars(redactText(value))
    .replace(URL_PATTERN, "")
    .replace(QUERY_STRING_PATTERN, "")
    .replace(INLINE_SECRET_PARAM_PATTERN, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return undefined;
  const cleaned = redactText(stripped).slice(0, ACTIVITY_DETAIL_MAX_LENGTH).trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Sanitize one delivered release title: redact runtime/env secrets, strip control characters,
 * scheme/protocol-relative URLs, query strings and inline secret key-value tokens, and cap to
 * 160 characters. Shared with RSS sample extraction so callers never see raw URLs or secrets.
 */
export function sanitizeReleaseTitle(value: string): string | undefined {
  const stripped = stripControlChars(redactText(value))
    .replace(URL_PATTERN, "")
    .replace(QUERY_STRING_PATTERN, "")
    .replace(INLINE_SECRET_PARAM_PATTERN, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return undefined;
  const finalTitle = redactText(stripped).slice(0, ACTIVITY_RELEASE_TITLE_MAX_LENGTH).trim();
  return finalTitle.length > 0 ? finalTitle : undefined;
}

function sanitizeReleaseSample(values: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  const cleaned: string[] = [];
  for (const raw of values.slice(0, 16)) {
    if (typeof raw !== "string") continue;
    const title = sanitizeReleaseTitle(raw);
    if (!title) continue;
    cleaned.push(title);
    if (cleaned.length >= ACTIVITY_RELEASE_SAMPLE_LIMIT) break;
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function cloneActivityEvent(event: ActivityEvent): ActivityEvent {
  return {
    ...event,
    ...(event.releaseSample ? { releaseSample: [...event.releaseSample] } : {}),
  };
}

export function matchesActivityFilter(event: ActivityEvent, filter: ActivityFilter): boolean {
  if (filter === "all") return true;
  if (filter === "error") return event.category === "error" || event.outcome !== "ok";
  return event.category === filter;
}

export function matchesActivityQuery(event: ActivityEvent, rawQuery: string | undefined): boolean {
  const q = rawQuery?.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    event.type,
    event.target,
    event.detail,
    event.errorCode,
    event.enrichmentStatus,
    ...(event.releaseSample ?? []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(q);
}

/** Append one automatically redacted operational event to the bounded in-memory ring buffer. */
export function recordActivity(input: ActivityEventInput): ActivityEvent {
  const detail = sanitizeDetail(input.detail);
  const releaseSample = sanitizeReleaseSample(input.releaseSample);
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
    ...(detail ? { detail } : {}),
    ...(releaseSample ? { releaseSample } : {}),
  };

  const ring = buffer();
  ring.unshift(event);
  if (ring.length > ACTIVITY_LOG_CAPACITY) {
    ring.length = ACTIVITY_LOG_CAPACITY;
  }
  emitActivityRecorded(event);
  try {
    sinkHolder().sink?.(cloneActivityEvent(event));
  } catch {
    /* Persistence sink failures must never disrupt searches, syncs, or downloads. */
  }
  return cloneActivityEvent(event);
}

export function listActivities(options?: {
  filter?: ActivityFilter;
  q?: string;
  limit?: number;
  offset?: number;
}): ActivityEvent[] {
  const filter = options?.filter ?? "all";
  const limit = Math.max(
    1,
    Math.min(ACTIVITY_LOG_CAPACITY, options?.limit ?? ACTIVITY_LOG_CAPACITY)
  );
  const offset = Math.max(0, options?.offset ?? 0);
  const ring = buffer();
  const filtered = ring.filter(
    (event) => matchesActivityFilter(event, filter) && matchesActivityQuery(event, options?.q)
  );
  return filtered.slice(offset, offset + limit).map(cloneActivityEvent);
}

export function countActivities(options?: { filter?: ActivityFilter; q?: string }): number {
  const filter = options?.filter ?? "all";
  return buffer().filter(
    (event) => matchesActivityFilter(event, filter) && matchesActivityQuery(event, options?.q)
  ).length;
}

export function clearActivities(): void {
  buffer().length = 0;
}
