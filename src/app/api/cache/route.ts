import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { MaintenanceModeError, writesEnabled } from "@/lib/write-gate";
import { describeError, logger } from "@/lib/logger";
import { recordActivity } from "@/lib/activity-log";
import { clearAllRuntimeCaches } from "@/orchestration/cache";
import { clearStoredEnrichments, getEnrichmentHealthSummary } from "@/sources/enrichment-store";
import { isSourceModuleId, SOURCE_MODULE_IDS, type SourceModuleId } from "@/sources/types";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const MAINTENANCE_ERROR_MESSAGE =
  "Wartungsmodus aktiv: Schreibvorgänge sind deaktiviert (PINGUFUNK_WRITES_ENABLED=0).";

/**
 * DELETE /api/cache
 * - Without query params: clears in-memory runtime caches only; remains usable in read-only mode
 *   and leaves all persisted database rows untouched.
 * - With `?scope=enrichment` (optional `&sourceModule=<SourceModuleId>`): enforces CSRF, validates
 *   parameters, fails closed with HTTP 503 when writes are disabled, and deletes matching
 *   SourceEnrichment rows plus in-memory enrichment cooldowns.
 */
export async function DELETE(request: NextRequest) {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;

  const { searchParams } = request.nextUrl;
  const scopes = searchParams.getAll("scope");
  const sourceModules = searchParams.getAll("sourceModule");
  if (scopes.length > 1 || sourceModules.length > 1) {
    return NextResponse.json(
      { error: "Duplicate query parameters are not allowed" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
  const rawScope = scopes[0] ?? null;
  const rawSourceModule = sourceModules[0] ?? null;

  if (rawScope === null && rawSourceModule === null) {
    try {
      clearAllRuntimeCaches();
      return NextResponse.json(
        {
          success: true,
          cleared: {
            memoryCaches: ["metadataCaches", "rulesetsCache"],
            legacyDatabaseRows: "preserved",
          },
        },
        { headers: NO_STORE_HEADERS }
      );
    } catch (error) {
      logger.error("Cache", "Failed to clear runtime memory caches", { ...describeError(error) });
      return NextResponse.json(
        { error: "Failed to clear cache" },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }
  }

  if (rawScope !== "enrichment") {
    const message =
      rawScope === null
        ? 'Query parameter "sourceModule" requires scope=enrichment'
        : 'Invalid cache scope (expected "enrichment")';
    return NextResponse.json({ error: message }, { status: 400, headers: NO_STORE_HEADERS });
  }

  let sourceModule: SourceModuleId | undefined;
  if (rawSourceModule !== null) {
    if (!isSourceModuleId(rawSourceModule)) {
      return NextResponse.json(
        {
          error: `Invalid sourceModule (expected one of: ${SOURCE_MODULE_IDS.join(", ")})`,
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    sourceModule = rawSourceModule;
  }

  if (!writesEnabled()) {
    return NextResponse.json(
      { error: MAINTENANCE_ERROR_MESSAGE },
      { status: 503, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const { deletedCount } = await clearStoredEnrichments(sourceModule);
    recordActivity({
      category: "sync",
      type: "cache.enrichment.clear",
      target: sourceModule ?? "all",
      resultCount: deletedCount,
      outcome: "ok",
    });

    return NextResponse.json(
      {
        success: true,
        scope: "enrichment",
        sourceModule: sourceModule ?? "all",
        deletedCount,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    if (error instanceof MaintenanceModeError) {
      return NextResponse.json(
        { error: MAINTENANCE_ERROR_MESSAGE },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }
    logger.error("Cache", "Failed to clear stored enrichment cache", { ...describeError(error) });
    return NextResponse.json(
      { error: "Failed to clear enrichment cache" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/** GET /api/cache - Return legacy TVDB table counts and active per-broadcaster enrichment health. */
export async function GET() {
  try {
    const [seriesCount, episodesCount, enrichmentHealth] = await Promise.all([
      prisma.tvdbSeries.count(),
      prisma.tvdbEpisode.count(),
      getEnrichmentHealthSummary(),
    ]);

    return NextResponse.json(
      {
        tvdbSeries: seriesCount,
        tvdbEpisodes: episodesCount,
        enrichmentHealth,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    logger.error("Cache", "Failed to read cache statistics", { ...describeError(error) });
    return NextResponse.json(
      { error: "Failed to get cache stats" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
