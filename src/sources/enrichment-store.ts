import { prisma } from "@/lib/db";
import { describeError, logger } from "@/lib/logger";
import { writesEnabled } from "@/lib/write-gate";
import { urlIdentityHash } from "./enrichment-cooldown";
import { computeFskCooldownSeconds, isUnavailableEnrichmentStatus } from "./fsk-window";
import {
  isSourceModuleId,
  type SourceEnrichmentStatus,
  type SourceFacts,
  type SourceModuleId,
} from "./types";

export {
  clearEnrichmentMemoryState,
  isInNegativeCooldown,
  markNegativeCooldown,
  mediaSourceIdentity,
  urlIdentityHash,
} from "./enrichment-cooldown";
export {
  clearStoredEnrichments,
  getEnrichmentHealthSummary,
  type EnrichmentHealthSummary,
} from "./enrichment-health";

const DEFAULT_ENRICHMENT_TTL_SECONDS = 6 * 60 * 60; // 6 hours
const UNAVAILABLE_ENRICHMENT_TTL_SECONDS = 900; // 15 minutes negative cache
const MIN_ENRICHMENT_TTL_SECONDS = 60;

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
  status: SourceEnrichmentStatus;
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
  const normalizedStatus: SourceEnrichmentStatus =
    row.status === "ok" ||
    row.status === "unavailable" ||
    row.status === "fsk_time_gated" ||
    row.status === "error"
      ? row.status
      : "ok";
  return {
    ...row,
    sourceModule: isSourceModuleId(row.sourceModule) ? row.sourceModule : "generic",
    status: normalizedStatus,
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
    (facts.status === "fsk_time_gated"
      ? computeFskCooldownSeconds(now)
      : facts.status === "unavailable"
        ? UNAVAILABLE_ENRICHMENT_TTL_SECONDS
        : DEFAULT_ENRICHMENT_TTL_SECONDS);
  const minExpiresAtMs = nowMs + MIN_ENRICHMENT_TTL_SECONDS * 1000;
  const defaultExpiresAtMs = nowMs + Math.max(MIN_ENRICHMENT_TTL_SECONDS, baseTtlSeconds) * 1000;
  // Clamp cache expiry to future availableUntil for active items, but never clamp into the past
  // or shorten negative-cache TTL for unavailable/fsk_time_gated rows.
  const availableUntilMs =
    facts.availableUntil instanceof Date && Number.isFinite(facts.availableUntil.getTime())
      ? facts.availableUntil.getTime()
      : null;
  const expiresAt =
    !isUnavailableEnrichmentStatus(facts.status) &&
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
