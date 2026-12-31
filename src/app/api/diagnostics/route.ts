import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { ACTIVITY_LOG_CAPACITY, type ActivityFilter } from "@/lib/activity-log";
import { ACTIVITY_RETENTION_MAX_ROWS, queryPersistedActivities } from "@/server/activity-store";

const ALLOWED_FILTERS = new Set<ActivityFilter>(["all", "search", "download", "sync", "error"]);
const MAX_DIAGNOSTICS_LIMIT = 500;
const MAX_DIAGNOSTICS_OFFSET = 10_000;
const MAX_QUERY_LENGTH = 120;

/**
 * Redacted operational audit-log endpoint for /logs.
 * Supports server-side `filter` (`all|search|download|sync|error`), `q` full-text search,
 * and `limit`/`offset` pagination across persisted `ActivityEvent` rows + live in-memory buffer.
 */
export const GET = withApiHandler({ scope: "Diagnostics" }, async ({ request }) => {
  const params = request.nextUrl.searchParams;
  const rawFilter = params.get("filter") ?? "all";
  const filter: ActivityFilter = ALLOWED_FILTERS.has(rawFilter as ActivityFilter)
    ? (rawFilter as ActivityFilter)
    : "all";

  const rawLimit = Number(params.get("limit") ?? ACTIVITY_LOG_CAPACITY);
  const limit =
    Number.isSafeInteger(rawLimit) && rawLimit >= 1
      ? Math.min(rawLimit, MAX_DIAGNOSTICS_LIMIT)
      : ACTIVITY_LOG_CAPACITY;

  const rawOffset = Number(params.get("offset") ?? 0);
  const offset =
    Number.isSafeInteger(rawOffset) && rawOffset >= 0
      ? Math.min(rawOffset, MAX_DIAGNOSTICS_OFFSET)
      : 0;

  const q = (params.get("q") ?? "").trim().slice(0, MAX_QUERY_LENGTH);

  const result = await queryPersistedActivities({ filter, q, limit, offset });
  return NextResponse.json({
    events: result.events,
    total: result.total,
    limit,
    offset,
    capacity: result.source === "database" ? ACTIVITY_RETENTION_MAX_ROWS : ACTIVITY_LOG_CAPACITY,
    filter,
    q,
    source: result.source,
  });
});
