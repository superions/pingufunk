import { databaseProvider, prisma } from "@/lib/db";
import { assertWritesEnabled } from "@/lib/write-gate";
import { clearEnrichmentMemoryState } from "./enrichment-cooldown";
import { isSourceModuleId, SOURCE_MODULE_IDS, type SourceModuleId } from "./types";

interface EnrichmentHealthEntry {
  sourceModule: SourceModuleId;
  total: number;
  okComplete: number;
  okIncomplete: number;
  unavailable: number;
}

export interface EnrichmentHealthSummary {
  modules: EnrichmentHealthEntry[];
  totals: {
    total: number;
    okComplete: number;
    okIncomplete: number;
    unavailable: number;
  };
}

interface EnrichmentHealthGroupRow {
  sourceModule: string;
  total: number | bigint | string | null;
  okComplete: number | bigint | string | null;
  unavailable: number | bigint | string | null;
}

/**
 * Aggregate active (`expiresAt > now`) SourceEnrichment rows per source module in SQL across
 * SQLite and PostgreSQL. Keeps legacy or partially populated `status="ok"` rows visible under
 * `okIncomplete` (missing non-empty `audioLanguage` or positive `width`/`height`) instead of
 * loading all rows into Node memory.
 */
export async function getEnrichmentHealthSummary(
  now: Date = new Date()
): Promise<EnrichmentHealthSummary> {
  const entries = new Map<SourceModuleId, EnrichmentHealthEntry>(
    SOURCE_MODULE_IDS.map((sourceModule) => [
      sourceModule,
      { sourceModule, total: 0, okComplete: 0, okIncomplete: 0, unavailable: 0 },
    ])
  );
  const totals = { total: 0, okComplete: 0, okIncomplete: 0, unavailable: 0 };

  const rows =
    databaseProvider === "postgresql"
      ? await prisma.$queryRaw<EnrichmentHealthGroupRow[]>`
          SELECT
            "sourceModule",
            COUNT(*) AS "total",
            COUNT(*) FILTER (WHERE
              "status" = 'ok'
              AND LOWER(btrim(COALESCE("audioLanguage", ''), E' \t\r\n')) NOT IN ('', 'und', 'unknown', 'mul', 'multi', 'zxx')
              AND "width" IS NOT NULL AND "width" > 0
              AND "height" IS NOT NULL AND "height" > 0
            ) AS "okComplete",
            COUNT(*) FILTER (WHERE "status" IN ('unavailable', 'fsk_time_gated')) AS "unavailable"
          FROM "SourceEnrichment"
          WHERE "expiresAt" > ${now.toISOString()}::timestamptz
          GROUP BY "sourceModule"
        `
      : await prisma.$queryRaw<EnrichmentHealthGroupRow[]>`
          SELECT
            "sourceModule",
            COUNT(*) AS "total",
            SUM(CASE WHEN
              "status" = 'ok'
              AND LOWER(trim(COALESCE("audioLanguage", ''), ' ' || char(9) || char(10) || char(13))) NOT IN ('', 'und', 'unknown', 'mul', 'multi', 'zxx')
              AND "width" IS NOT NULL AND "width" > 0
              AND "height" IS NOT NULL AND "height" > 0
            THEN 1 ELSE 0 END) AS "okComplete",
            SUM(CASE WHEN "status" IN ('unavailable', 'fsk_time_gated') THEN 1 ELSE 0 END) AS "unavailable"
          FROM "SourceEnrichment"
          WHERE "expiresAt" > ${now}
          GROUP BY "sourceModule"
        `;

  for (const row of rows) {
    const moduleId: SourceModuleId = isSourceModuleId(row.sourceModule)
      ? row.sourceModule
      : "generic";
    const entry = entries.get(moduleId)!;
    // Coerce SQL bigint / numeric strings explicitly across both Prisma 7 driver adapters.
    const total = Number(row.total ?? 0);
    const okComplete = Number(row.okComplete ?? 0);
    const unavailable = Number(row.unavailable ?? 0);
    const okIncomplete = Math.max(0, total - okComplete - unavailable);

    entry.total += total;
    entry.okComplete += okComplete;
    entry.okIncomplete += okIncomplete;
    entry.unavailable += unavailable;

    totals.total += total;
    totals.okComplete += okComplete;
    totals.okIncomplete += okIncomplete;
    totals.unavailable += unavailable;
  }

  return {
    modules: SOURCE_MODULE_IDS.map((id) => entries.get(id)!),
    totals,
  };
}

const KNOWN_NON_GENERIC_MODULES = SOURCE_MODULE_IDS.filter((id) => id !== "generic");

/**
 * Delete persisted SourceEnrichment rows (all modules or one specific broadcaster) and clear
 * in-memory negative cooldowns so subsequent searches probe fresh source facts.
 * Clearing `"generic"` also deletes unrecognized/legacy `sourceModule` rows folded into `"generic"`
 * by `getEnrichmentHealthSummary()`. Fails closed via `assertWritesEnabled()` before any mutation.
 */
export async function clearStoredEnrichments(
  sourceModule?: SourceModuleId
): Promise<{ deletedCount: number }> {
  assertWritesEnabled();
  const result = sourceModule
    ? await prisma.sourceEnrichment.deleteMany({
        where:
          sourceModule === "generic"
            ? { sourceModule: { notIn: KNOWN_NON_GENERIC_MODULES } }
            : { sourceModule },
      })
    : await prisma.sourceEnrichment.deleteMany();
  clearEnrichmentMemoryState();
  return { deletedCount: result.count };
}
