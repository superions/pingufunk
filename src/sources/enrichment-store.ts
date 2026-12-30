import { createHash } from "node:crypto";
import { databaseProvider, prisma } from "@/lib/db";
import { registerCacheClearHook } from "@/lib/cache";
import { assertWritesEnabled, writesEnabled } from "@/lib/write-gate";
import { describeError, logger } from "@/lib/logger";
import { createProcessSingleton } from "@/lib/process-singleton";
import { stableUrlIdentity } from "@/lib/language-editions";
import { youtubeRenditionIdentity, type YoutubeSourceReference } from "@/lib/youtube-source";
import {
  isSourceModuleId,
  SOURCE_MODULE_IDS,
  type SourceFacts,
  type SourceModuleId,
} from "./types";

const DEFAULT_ENRICHMENT_TTL_SECONDS = 6 * 60 * 60; // 6 hours
const UNAVAILABLE_ENRICHMENT_TTL_SECONDS = 900; // 15 minutes negative cache
const MIN_ENRICHMENT_TTL_SECONDS = 60;
const NEGATIVE_COOLDOWN_MS = 60_000;

/**
 * Share negative cooldowns across Next.js Turbopack server bundles via `globalThis` so
 * `DELETE /api/cache?scope=enrichment` clears cooldowns visible to search routes & workers.
 */
function getNegativeCooldowns(): Map<string, number> {
  return createProcessSingleton(
    "sources.enrichmentNegativeCooldowns",
    () => new Map<string, number>()
  );
}

export function clearEnrichmentMemoryState(): void {
  getNegativeCooldowns().clear();
}

registerCacheClearHook(clearEnrichmentMemoryState);

export function isInNegativeCooldown(urlHash: string): boolean {
  const map = getNegativeCooldowns();
  const until = map.get(urlHash);
  if (!until) return false;
  if (Date.now() < until) return true;
  map.delete(urlHash);
  return false;
}

export function markNegativeCooldown(urlHash: string, ms = NEGATIVE_COOLDOWN_MS): void {
  const map = getNegativeCooldowns();
  map.set(urlHash, Date.now() + ms);
  if (map.size > 2048) {
    const oldest = map.keys().next().value;
    if (oldest) map.delete(oldest);
  }
}

/** Stable URL identity hash stripped of short-lived query tokens (e.g. Akamai signatures). */
export function urlIdentityHash(url: string): string {
  return createHash("sha256").update(stableUrlIdentity(url)).digest("hex");
}

/** Canonical media identity shared across NZB/JobSpec and SourceEnrichment. */
export function mediaSourceIdentity(url: string, source?: YoutubeSourceReference): string {
  if (source) return createHash("sha256").update(youtubeRenditionIdentity(source)).digest("hex");
  return urlIdentityHash(url);
}

export interface StoredEnrichmentRow {
  urlHash: string;
  sourceModule: SourceModuleId;
  audioLanguage: string | null;
  subtitleLanguagesJson: string | null;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  width: number | null;
  height: number | null;
  availableUntil: Date | null;
  extraJson: string | null;
  status: "ok" | "unavailable" | "error";
  enrichedAt: Date;
  expiresAt: Date;
}

function mapRow(row: {
  urlHash: string;
  sourceModule: string;
  audioLanguage: string | null;
  subtitleLanguagesJson: string | null;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  width: number | null;
  height: number | null;
  availableUntil: Date | null;
  extraJson: string | null;
  status: string;
  enrichedAt: Date;
  expiresAt: Date;
}): StoredEnrichmentRow {
  return {
    ...row,
    sourceModule: isSourceModuleId(row.sourceModule) ? row.sourceModule : "generic",
    status: (["ok", "unavailable", "error"].includes(row.status) ? row.status : "ok") as
      "ok" | "unavailable" | "error",
  };
}

/**
 * A `status="ok"` row with no verified audio language, video dimensions, expiry,
 * or edition flags carries no enrichment facts (e.g. a fallback that only copied a
 * Filmliste subtitle URL after a transient probe failure) and must not poison the cache.
 */
function isEmptyOkEnrichment(row: {
  status: string;
  audioLanguage: string | null;
  width: number | null;
  height: number | null;
  availableUntil: Date | null;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
}): boolean {
  return (
    row.status === "ok" &&
    row.audioLanguage === null &&
    row.width === null &&
    row.height === null &&
    row.availableUntil === null &&
    !row.originalVersion &&
    !row.audioDescription &&
    !row.signLanguage &&
    !row.clearSpeech
  );
}

export async function getStoredEnrichment(url: string): Promise<StoredEnrichmentRow | null> {
  if (!url) return null;
  const hash = urlIdentityHash(url);
  try {
    const nowMs = Date.now();
    const row = await prisma.sourceEnrichment.findUnique({ where: { urlHash: hash } });
    if (!row || row.expiresAt.getTime() <= nowMs) return null;
    if (row.status === "ok" && row.availableUntil && row.availableUntil.getTime() <= nowMs) {
      return null;
    }
    if (isEmptyOkEnrichment(row)) return null;
    return mapRow(row);
  } catch (error) {
    logger.warn("Sources", "Failed to read SourceEnrichment row", describeError(error));
    return null;
  }
}

export async function getStoredEnrichments(
  urls: string[]
): Promise<Map<string, StoredEnrichmentRow>> {
  const result = new Map<string, StoredEnrichmentRow>();
  const uniqueHashes = [...new Set(urls.filter(Boolean).map(urlIdentityHash))];
  if (uniqueHashes.length === 0) return result;
  const now = new Date();
  const nowMs = now.getTime();
  // Chunk IN queries to stay well below SQLite's bind-parameter limit on large Arr libraries.
  const chunkSize = 500;
  for (let i = 0; i < uniqueHashes.length; i += chunkSize) {
    const slice = uniqueHashes.slice(i, i + chunkSize);
    const rows = await prisma.sourceEnrichment.findMany({
      where: {
        urlHash: { in: slice },
        expiresAt: { gt: now },
      },
    });
    for (const row of rows) {
      if (row.status === "ok" && row.availableUntil && row.availableUntil.getTime() <= nowMs) {
        continue;
      }
      if (isEmptyOkEnrichment(row)) continue;
      result.set(row.urlHash, mapRow(row));
    }
  }
  return result;
}

/** Persist enrichment facts under strict writesEnabled() guard so read-only startups never fail. */
export async function saveStoredEnrichment(
  url: string,
  facts: SourceFacts,
  ttlSeconds?: number
): Promise<void> {
  if (!writesEnabled() || !url) return;
  if (
    isEmptyOkEnrichment({
      status: facts.status,
      audioLanguage: facts.audioLanguage,
      width: facts.width ?? null,
      height: facts.height ?? null,
      availableUntil: facts.availableUntil ?? null,
      originalVersion: facts.originalVersion,
      audioDescription: facts.audioDescription,
      signLanguage: facts.signLanguage,
      clearSpeech: facts.clearSpeech,
    })
  ) {
    return;
  }
  const urlHash = urlIdentityHash(url);
  const now = new Date();
  const nowMs = now.getTime();
  const baseTtlSeconds =
    ttlSeconds ??
    (facts.status === "unavailable"
      ? UNAVAILABLE_ENRICHMENT_TTL_SECONDS
      : DEFAULT_ENRICHMENT_TTL_SECONDS);
  const minExpiresAtMs = nowMs + MIN_ENRICHMENT_TTL_SECONDS * 1000;
  const defaultExpiresAtMs = nowMs + Math.max(MIN_ENRICHMENT_TTL_SECONDS, baseTtlSeconds) * 1000;
  // Clamp cache expiry to future availableUntil for active items, but never clamp into the past
  // or shorten negative-cache TTL for unavailable rows (prevents immediate refetch loops).
  const availableUntilMs =
    facts.availableUntil instanceof Date && Number.isFinite(facts.availableUntil.getTime())
      ? facts.availableUntil.getTime()
      : null;
  const expiresAt =
    facts.status !== "unavailable" &&
    availableUntilMs !== null &&
    availableUntilMs > nowMs &&
    availableUntilMs < defaultExpiresAtMs
      ? new Date(Math.max(minExpiresAtMs, availableUntilMs))
      : new Date(defaultExpiresAtMs);
  const subtitleLanguagesJson =
    facts.subtitleLanguages && facts.subtitleLanguages.length > 0
      ? JSON.stringify([...new Set(facts.subtitleLanguages)])
      : facts.subtitleLanguage
        ? JSON.stringify([facts.subtitleLanguage])
        : null;
  let mergedExtraJson = facts.extraJson ?? null;
  if (
    facts.subtitleTracks?.length ||
    facts.audioTracks?.length ||
    facts.mediaCodecs ||
    facts.resolvedUrl ||
    facts.sourceAudioEvidence ||
    facts.fallbackFrom
  ) {
    let base: Record<string, unknown> = {};
    if (mergedExtraJson) {
      try {
        const parsed: unknown = JSON.parse(mergedExtraJson);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          base = parsed as Record<string, unknown>;
        }
      } catch {
        base = {};
      }
    }
    if (facts.subtitleTracks?.length && !base.subtitleTracks) {
      base.subtitleTracks = facts.subtitleTracks;
    }
    if (facts.audioTracks?.length && !base.audioTracks) {
      base.audioTracks = facts.audioTracks;
    }
    if (facts.mediaCodecs && !base.mediaCodecs) {
      base.mediaCodecs = facts.mediaCodecs;
    }
    if (facts.resolvedUrl && !base.resolvedUrl) {
      base.resolvedUrl = facts.resolvedUrl;
    }
    if (facts.sourceAudioEvidence && !base.sourceAudioEvidence) {
      base.sourceAudioEvidence = facts.sourceAudioEvidence;
    }
    if (facts.fallbackFrom && !base.fallbackFrom) {
      base.fallbackFrom = facts.fallbackFrom;
    }
    mergedExtraJson = JSON.stringify(base);
  }
  try {
    await prisma.sourceEnrichment.upsert({
      where: { urlHash },
      create: {
        urlHash,
        sourceModule: facts.sourceModule,
        audioLanguage: facts.audioLanguage,
        subtitleLanguagesJson,
        originalVersion: facts.originalVersion,
        audioDescription: facts.audioDescription,
        signLanguage: facts.signLanguage,
        clearSpeech: facts.clearSpeech,
        width: facts.width ?? null,
        height: facts.height ?? null,
        availableUntil: facts.availableUntil ?? null,
        extraJson: mergedExtraJson,
        status: facts.status,
        enrichedAt: now,
        expiresAt,
      },
      update: {
        sourceModule: facts.sourceModule,
        audioLanguage: facts.audioLanguage,
        subtitleLanguagesJson,
        originalVersion: facts.originalVersion,
        audioDescription: facts.audioDescription,
        signLanguage: facts.signLanguage,
        clearSpeech: facts.clearSpeech,
        width: facts.width ?? null,
        height: facts.height ?? null,
        availableUntil: facts.availableUntil ?? null,
        extraJson: mergedExtraJson,
        status: facts.status,
        enrichedAt: now,
        expiresAt,
      },
    });
  } catch {
    logger.warn("Sources", "Failed to persist SourceEnrichment row", {
      sourceModule: facts.sourceModule,
    });
  }
}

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
            COUNT(*) FILTER (WHERE "status" = 'unavailable') AS "unavailable"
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
            SUM(CASE WHEN "status" = 'unavailable' THEN 1 ELSE 0 END) AS "unavailable"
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
