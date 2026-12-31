import {
  countActivities,
  hasActivityPersistenceSink,
  listActivities,
  matchesActivityFilter,
  matchesActivityQuery,
  registerActivityPersistenceSink,
  type ActivityCategory,
  type ActivityEvent,
  type ActivityFilter,
  type ActivityOutcome,
} from "@/lib/activity-log";
import { databaseProvider, prisma } from "@/lib/db";
import { describeError, logger } from "@/lib/logger";
import { createProcessSingleton } from "@/lib/process-singleton";
import { writesEnabled } from "@/lib/write-gate";

export const ACTIVITY_RETENTION_MAX_ROWS = 3_000;
const MAX_PENDING_WRITES = 500;
const WRITE_BATCH_SIZE = 50;

interface ActivityStoreState {
  pending: ActivityEvent[];
  draining: Promise<void> | null;
  scheduled: boolean;
}

function getStoreState(): ActivityStoreState {
  return createProcessSingleton<ActivityStoreState>("activityStoreQueue", () => ({
    pending: [],
    draining: null,
    scheduled: false,
  }));
}

function parseReleaseSampleJson(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const valid = parsed.filter(
      (entry): entry is string => typeof entry === "string" && entry.length > 0
    );
    return valid.length > 0 ? valid : undefined;
  } catch {
    return undefined;
  }
}

function toActivityCategory(raw: string): ActivityCategory {
  if (raw === "search" || raw === "download" || raw === "sync" || raw === "error") return raw;
  return "error";
}

function toActivityOutcome(raw: string): ActivityOutcome {
  if (raw === "ok" || raw === "partial" || raw === "error") return raw;
  return "error";
}

function rowToActivityEvent(row: {
  id: string;
  createdAt: Date;
  category: string;
  type: string;
  target: string;
  outcome: string;
  durationMs: number | null;
  resultCount: number | null;
  enrichmentStatus: string | null;
  errorCode: string | null;
  detail: string | null;
  releaseSampleJson: string | null;
}): ActivityEvent {
  const releaseSample = parseReleaseSampleJson(row.releaseSampleJson);
  return {
    id: row.id,
    timestamp: row.createdAt.toISOString(),
    category: toActivityCategory(row.category),
    type: row.type,
    target: row.target,
    outcome: toActivityOutcome(row.outcome),
    ...(row.durationMs !== null ? { durationMs: row.durationMs } : {}),
    ...(row.resultCount !== null ? { resultCount: row.resultCount } : {}),
    ...(row.enrichmentStatus ? { enrichmentStatus: row.enrichmentStatus } : {}),
    ...(row.errorCode ? { errorCode: row.errorCode } : {}),
    ...(row.detail ? { detail: row.detail } : {}),
    ...(releaseSample ? { releaseSample } : {}),
  };
}

function eventToDbRow(event: ActivityEvent) {
  const createdAt = new Date(event.timestamp);
  return {
    id: event.id,
    createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt,
    category: event.category,
    type: event.type,
    target: event.target,
    outcome: event.outcome,
    durationMs: event.durationMs ?? null,
    resultCount: event.resultCount ?? null,
    enrichmentStatus: event.enrichmentStatus ?? null,
    errorCode: event.errorCode ?? null,
    detail: event.detail ?? null,
    releaseSampleJson: event.releaseSample?.length ? JSON.stringify(event.releaseSample) : null,
  };
}

async function drainOnce(): Promise<void> {
  const state = getStoreState();
  while (state.pending.length > 0) {
    if (!writesEnabled()) {
      state.pending.length = 0;
      return;
    }
    const batch = state.pending.splice(0, WRITE_BATCH_SIZE);
    try {
      await prisma.activityEvent.createMany({
        data: batch.map(eventToDbRow),
      });
    } catch (error) {
      logger.warn("ActivityStore", "Failed to persist activity event batch", describeError(error));
    }
  }
}

function scheduleDrain(): void {
  const state = getStoreState();
  if (state.draining || state.scheduled) return;
  state.scheduled = true;
  queueMicrotask(() => {
    state.scheduled = false;
    if (state.draining || state.pending.length === 0) return;
    const run = drainOnce().finally(() => {
      if (state.draining === run) state.draining = null;
      if (state.pending.length > 0 && writesEnabled()) scheduleDrain();
    });
    state.draining = run;
  });
}

function enqueueActivityPersistence(event: ActivityEvent): void {
  // Strict RAM-only mode under PINGUFUNK_WRITES_ENABLED=0.
  if (!writesEnabled()) return;
  const state = getStoreState();
  if (state.pending.length >= MAX_PENDING_WRITES) {
    state.pending.shift();
  }
  state.pending.push(event);
  scheduleDrain();
}

/**
 * Install the bounded async Prisma write sink onto `src/lib/activity-log.ts`.
 * Returns an uninstall callback (useful for clean test teardown).
 */
export function registerActivityPersistence(): () => void {
  registerActivityPersistenceSink(enqueueActivityPersistence);
  return () => {
    registerActivityPersistenceSink(null);
    const state = getStoreState();
    state.pending.length = 0;
  };
}

/** Drain all currently queued activity events to the database (used on graceful shutdown & tests). */
export async function flushActivityPersistence(): Promise<void> {
  const state = getStoreState();
  if (state.draining) await state.draining;
  if (state.pending.length > 0) {
    const run = drainOnce().finally(() => {
      if (state.draining === run) state.draining = null;
    });
    state.draining = run;
    await run;
  }
}

/** Enforce the reconstructible ActivityEvent row cap (default 3,000 rows). Strict no-op when writes are disabled. */
export async function pruneActivityEvents(maxRows = ACTIVITY_RETENTION_MAX_ROWS): Promise<number> {
  if (!writesEnabled() || maxRows < 1) return 0;
  try {
    const boundary = await prisma.activityEvent.findMany({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: maxRows,
      take: 1,
      select: { createdAt: true, id: true },
    });
    const cutoff = boundary[0];
    if (!cutoff) return 0;
    const deleted = await prisma.activityEvent.deleteMany({
      where: {
        OR: [
          { createdAt: { lt: cutoff.createdAt } },
          { createdAt: cutoff.createdAt, id: { lte: cutoff.id } },
        ],
      },
    });
    return deleted.count;
  } catch (error) {
    logger.warn(
      "ActivityStore",
      "Failed to prune ActivityEvent retention cap",
      describeError(error)
    );
    return 0;
  }
}

function buildContainsFilter(q: string) {
  return databaseProvider === "postgresql"
    ? { contains: q, mode: "insensitive" as const }
    : { contains: q };
}

/**
 * Query persisted audit events with filter, case-insensitive full-text search, and pagination.
 * Merges any unflushed ring-buffer events on `offset === 0` so live activity is immediately visible,
 * and stays cleanly in-memory for DB-less unit tests.
 */
export async function queryPersistedActivities(options: {
  filter: ActivityFilter;
  q?: string;
  limit: number;
  offset: number;
}): Promise<{ events: ActivityEvent[]; total: number; source: "database" | "memory" }> {
  const q = options.q?.trim() ?? "";

  // Pure unit tests that never booted activity persistence read directly from the in-memory ring buffer.
  if (process.env.VITEST === "true" && !hasActivityPersistenceSink()) {
    return {
      events: listActivities({
        filter: options.filter,
        q,
        limit: options.limit,
        offset: options.offset,
      }),
      total: countActivities({ filter: options.filter, q }),
      source: "memory",
    };
  }

  const clauses: Record<string, unknown>[] = [];
  if (options.filter === "error") {
    clauses.push({ OR: [{ category: "error" }, { outcome: { not: "ok" } }] });
  } else if (options.filter !== "all") {
    clauses.push({ category: options.filter });
  }
  if (q) {
    const match = buildContainsFilter(q);
    clauses.push({
      OR: [
        { type: match },
        { target: match },
        { detail: match },
        { errorCode: match },
        { enrichmentStatus: match },
        { releaseSampleJson: match },
      ],
    });
  }
  const where = clauses.length > 0 ? { AND: clauses } : {};

  try {
    const [dbTotal, rows] = await Promise.all([
      prisma.activityEvent.count({ where }),
      prisma.activityEvent.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: options.limit,
        skip: options.offset,
      }),
    ]);

    const dbEvents = rows.map(rowToActivityEvent);
    if (options.offset > 0) {
      return { events: dbEvents, total: dbTotal, source: "database" };
    }

    // Include recent in-memory events not yet flushed (or recorded in read-only mode) without duplicates.
    const dbIds = new Set(dbEvents.map((e) => e.id));
    const memOnly = listActivities({ filter: options.filter, q }).filter(
      (event) =>
        !dbIds.has(event.id) &&
        matchesActivityFilter(event, options.filter) &&
        matchesActivityQuery(event, q)
    );
    const merged = [...memOnly, ...dbEvents]
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, options.limit);

    return {
      events: merged,
      total: dbTotal + memOnly.length,
      source: "database",
    };
  } catch (error) {
    logger.warn("ActivityStore", "Falling back to in-memory activity buffer", describeError(error));
    return {
      events: listActivities({
        filter: options.filter,
        q,
        limit: options.limit,
        offset: options.offset,
      }),
      total: countActivities({ filter: options.filter, q }),
      source: "memory",
    };
  }
}
