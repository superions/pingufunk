import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { prisma } from "@/lib/db";
import { MaintenanceModeError, writesEnabled } from "@/lib/write-gate";
import { recordActivity } from "@/lib/activity-log";
import { clearAllRuntimeCaches } from "@/orchestration/cache";
import { clearStoredEnrichments, getEnrichmentHealthSummary } from "@/sources/enrichment-store";
import { isSourceModuleId, SOURCE_MODULE_IDS, type SourceModuleId } from "@/sources/types";

export const dynamic = "force-dynamic";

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
export const DELETE = withApiHandler(
  { scope: "Cache", csrf: true, errorMessage: "Cache konnte nicht geleert werden." },
  async ({ request }) => {
    const { searchParams } = request.nextUrl;
    const scopes = searchParams.getAll("scope");
    const sourceModules = searchParams.getAll("sourceModule");
    if (scopes.length > 1 || sourceModules.length > 1) {
      return NextResponse.json(
        { error: "Doppelte Abfrageparameter sind nicht zulässig." },
        { status: 400 }
      );
    }
    const rawScope = scopes[0] ?? null;
    const rawSourceModule = sourceModules[0] ?? null;

    if (rawScope === null && rawSourceModule === null) {
      clearAllRuntimeCaches();
      return NextResponse.json({
        success: true,
        cleared: {
          memoryCaches: ["metadataCaches", "rulesetsCache"],
          legacyDatabaseRows: "preserved",
        },
      });
    }

    if (rawScope !== "enrichment") {
      const message =
        rawScope === null
          ? "Parameter „sourceModule“ erfordert scope=enrichment."
          : "Ungültiger Cache-Bereich (erwartet „enrichment“).";
      return NextResponse.json({ error: message }, { status: 400 });
    }

    let sourceModule: SourceModuleId | undefined;
    if (rawSourceModule !== null) {
      if (!isSourceModuleId(rawSourceModule)) {
        return NextResponse.json(
          {
            error: `Ungültiges Sendermodul (erwartet: ${SOURCE_MODULE_IDS.join(", ")}).`,
          },
          { status: 400 }
        );
      }
      sourceModule = rawSourceModule;
    }

    if (!writesEnabled()) {
      return NextResponse.json({ error: MAINTENANCE_ERROR_MESSAGE }, { status: 503 });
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

      return NextResponse.json({
        success: true,
        scope: "enrichment",
        sourceModule: sourceModule ?? "all",
        deletedCount,
      });
    } catch (error) {
      if (error instanceof MaintenanceModeError) {
        return NextResponse.json({ error: MAINTENANCE_ERROR_MESSAGE }, { status: 503 });
      }
      throw error;
    }
  }
);

/** GET /api/cache - Return legacy TVDB table counts and active per-broadcaster enrichment health. */
export const GET = withApiHandler(
  { scope: "Cache", errorMessage: "Cache-Status konnte nicht geladen werden." },
  async () => {
    const [seriesCount, episodesCount, enrichmentHealth] = await Promise.all([
      prisma.tvdbSeries.count(),
      prisma.tvdbEpisode.count(),
      getEnrichmentHealthSummary(),
    ]);
    return NextResponse.json({
      tvdbSeries: seriesCount,
      tvdbEpisodes: episodesCount,
      enrichmentHealth,
    });
  }
);
