import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { ACTIVITY_LOG_CAPACITY, listActivities } from "@/lib/activity-log";

const ALLOWED_FILTERS = new Set(["all", "search", "download", "sync", "error"]);

/** Live redacted ring-buffer diagnostics for /logs; never returns secrets or raw payloads. */
export const GET = withApiHandler({ scope: "Diagnostics" }, async ({ request }) => {
  const rawFilter = request.nextUrl.searchParams.get("filter") ?? "all";
  const filter = ALLOWED_FILTERS.has(rawFilter)
    ? (rawFilter as "all" | "search" | "download" | "sync" | "error")
    : "all";
  const rawLimit = Number(request.nextUrl.searchParams.get("limit") ?? ACTIVITY_LOG_CAPACITY);
  const limit =
    Number.isSafeInteger(rawLimit) && rawLimit >= 1
      ? Math.min(rawLimit, ACTIVITY_LOG_CAPACITY)
      : ACTIVITY_LOG_CAPACITY;

  const events = listActivities({ filter, limit });
  return NextResponse.json({
    events,
    total: events.length,
    capacity: ACTIVITY_LOG_CAPACITY,
    filter,
  });
});
