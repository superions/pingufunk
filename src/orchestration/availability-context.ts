import { prisma } from "@/lib/db";
import { resolutionBucket } from "@/lib/rendition-quality";
import { readBundledLocalShow } from "@/metadata/shows-catalogue";
import { ensureRulesetsLoaded } from "@/matching/rulesets";
import { buildSeasonConsistentRuntimes } from "@/matching/series-episode-match";
import { verifiedRuleTopics } from "@/matching/tv-search-terms";
import { primaryItemUrl } from "@/sources/enrichment-renditions";
import { getStoredEnrichments, urlIdentityHash } from "@/sources/enrichment-store";
import { isSourceModuleId, SOURCE_MODULE_DISPLAY_NAMES } from "@/sources/types";
import type { ApiResultItem } from "@/types";

export interface SourceAvailabilityBadge {
  source: string;
  sourceModule: string;
  resolution: string | null;
  audioLanguage: string | null;
  adOrOvOnly: boolean;
  availableUntil: string | null;
  label: string;
  url: string;
}

const MAX_SERIES_AVAILABILITY_SEARCH_TERMS = 6;
export const EXPIRING_SOON_DAYS = 7;
const MS_PER_DAY = 86_400_000;

export interface BatchedSeriesAvailabilityContext {
  seasonRuntimesBySeries: Map<number, Map<number, number>>;
  hasExplicitAbsoluteNumbersBySeries: Set<number>;
  duplicateAbsoluteNumbersBySeries: Map<number, Set<number>>;
  extraAliasesBySeries: Map<number, string[]>;
  ruleTopicsBySeries: Map<number, string[]>;
}

function sourceDisplayName(channel: string, sourceModule?: string): string {
  if (sourceModule && isSourceModuleId(sourceModule)) {
    if (sourceModule === "youtube" || sourceModule === "arte" || sourceModule === "srf") {
      return SOURCE_MODULE_DISPLAY_NAMES[sourceModule];
    }
    if (sourceModule === "generic") {
      return channel || "Mediathek";
    }
    return channel || SOURCE_MODULE_DISPLAY_NAMES[sourceModule];
  }
  if (/^arte/i.test(channel)) return SOURCE_MODULE_DISPLAY_NAMES.arte;
  if (/^srf/i.test(channel)) return SOURCE_MODULE_DISPLAY_NAMES.srf;
  return channel || "Mediathek";
}

function futureIsoOrNull(date: Date | null | undefined, nowMs: number): string | null {
  if (!date) return null;
  const time = date.getTime();
  if (!Number.isFinite(time) || time <= nowMs) return null;
  return date.toISOString();
}

function earliestIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

export function isWithinDays(iso: string | null, nowMs: number, days: number): boolean {
  if (!iso) return false;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && ts > nowMs && ts <= nowMs + days * MS_PER_DAY;
}

export function buildSourceBadges(
  items: ApiResultItem[],
  enrichmentMap: Awaited<ReturnType<typeof getStoredEnrichments>>,
  nowMs: number
): {
  status: "available" | "ad_or_ov_only" | "not_found";
  badges: SourceAvailabilityBadge[];
  earliestAvailableUntil: string | null;
} {
  if (items.length === 0) {
    return { status: "not_found", badges: [], earliestAvailableUntil: null };
  }
  const bySource = new Map<string, SourceAvailabilityBadge>();
  let hasStandardAvailable = false;
  let earliestAvailableUntil: string | null = null;

  for (const item of items) {
    const url = primaryItemUrl(item);
    const hash = url ? urlIdentityHash(url) : "";
    const enriched = hash ? enrichmentMap.get(hash) : undefined;
    if (enriched?.status === "unavailable") continue;
    const isYoutube = item.sourceProviderId === "youtube";
    const sourceModule = isYoutube ? "youtube" : (enriched?.sourceModule ?? "generic");
    const source = sourceDisplayName(item.channel, sourceModule);
    const resolution =
      enriched?.width && enriched?.height
        ? resolutionBucket(enriched.width, enriched.height)
        : null;
    const resLabel = resolution && resolution !== "UNKNOWN" ? resolution : null;
    const audioLanguage = enriched?.audioLanguage ?? item.audioLanguage ?? null;
    const isAdOrOvOnly = Boolean(
      enriched &&
      (enriched.audioDescription ||
        enriched.signLanguage ||
        (enriched.originalVersion && audioLanguage !== "de"))
    );
    const availableUntil = futureIsoOrNull(enriched?.availableUntil, nowMs);
    earliestAvailableUntil = earliestIso(earliestAvailableUntil, availableUntil);
    if (!isAdOrOvOnly) hasStandardAvailable = true;

    const parts = [source];
    if (resLabel) parts.push(resLabel);
    if (isAdOrOvOnly) {
      parts.push(
        enriched?.audioDescription ? "nur AD" : enriched?.signLanguage ? "nur DGS" : "nur OV"
      );
    } else if (audioLanguage) {
      parts.push(audioLanguage.toUpperCase());
    }
    const label = parts.join(" ");
    const key = `${source}:${isAdOrOvOnly ? "alt" : "std"}`;
    const existing = bySource.get(key);
    // Prefer higher resolution or enriched entries for the same broadcaster, retaining earliest expiry.
    if (!existing || (!existing.resolution && resLabel)) {
      bySource.set(key, {
        source,
        sourceModule,
        resolution: resLabel,
        audioLanguage,
        adOrOvOnly: isAdOrOvOnly,
        availableUntil: earliestIso(existing?.availableUntil ?? null, availableUntil),
        label,
        url,
      });
    } else if (availableUntil) {
      existing.availableUntil = earliestIso(existing.availableUntil, availableUntil);
    }
  }

  const badges = [...bySource.values()];
  if (badges.length === 0) {
    return { status: "not_found", badges: [], earliestAvailableUntil: null };
  }
  return {
    status: hasStandardAvailable ? "available" : "ad_or_ov_only",
    badges,
    earliestAvailableUntil,
  };
}

function parseTvdbAliasNames(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) =>
        entry && typeof entry === "object" && typeof Reflect.get(entry, "name") === "string"
          ? String(Reflect.get(entry, "name")).trim()
          : ""
      )
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Load batched read-only availability context across all wanted series (2 bounded DB queries,
 * 0 N+1 queries, 0 external HTTP calls).
 */
export async function loadBatchedSeriesAvailabilityContext(
  tvdbIds: readonly number[],
  tolerancePercent: number
): Promise<BatchedSeriesAvailabilityContext> {
  const seasonRuntimesBySeries = new Map<number, Map<number, number>>();
  const hasExplicitAbsoluteNumbersBySeries = new Set<number>();
  const duplicateAbsoluteNumbersBySeries = new Map<number, Set<number>>();
  const extraAliasesBySeries = new Map<number, string[]>();
  const ruleTopicsBySeries = new Map<number, string[]>();

  if (tvdbIds.length === 0) {
    return {
      seasonRuntimesBySeries,
      hasExplicitAbsoluteNumbersBySeries,
      duplicateAbsoluteNumbersBySeries,
      extraAliasesBySeries,
      ruleTopicsBySeries,
    };
  }

  const uniqueIds = [...new Set(tvdbIds)];
  const idChunks: number[][] = [];
  for (let i = 0; i < uniqueIds.length; i += 500) {
    idChunks.push(uniqueIds.slice(i, i + 500));
  }

  // 1. Batched season runtimes & absolute-number inventory across ALL episodes (including
  //    already-downloaded `hasFile: true` rows) so S2.1 runtime inference and Stage-2c anime
  //    fail-closed checks match live `matchSonarrEpisodes()`.
  const episodesBySeries = new Map<
    number,
    Array<{ seasonNumber: number; runtime: number | null }>
  >();
  const seenAbsoluteBySeries = new Map<number, Set<number>>();
  for (const chunk of idChunks) {
    const rows = await prisma.arrEpisode.findMany({
      where: { seriesTvdbId: { in: chunk } },
      select: {
        seriesTvdbId: true,
        seasonNumber: true,
        runtimeMinutes: true,
        absoluteEpisodeNumber: true,
      },
    });
    for (const row of rows) {
      let list = episodesBySeries.get(row.seriesTvdbId);
      if (!list) {
        list = [];
        episodesBySeries.set(row.seriesTvdbId, list);
      }
      list.push({ seasonNumber: row.seasonNumber, runtime: row.runtimeMinutes });
      if (typeof row.absoluteEpisodeNumber === "number" && row.absoluteEpisodeNumber > 0) {
        hasExplicitAbsoluteNumbersBySeries.add(row.seriesTvdbId);
        let seen = seenAbsoluteBySeries.get(row.seriesTvdbId);
        if (!seen) {
          seen = new Set<number>();
          seenAbsoluteBySeries.set(row.seriesTvdbId, seen);
        }
        if (seen.has(row.absoluteEpisodeNumber)) {
          let dupes = duplicateAbsoluteNumbersBySeries.get(row.seriesTvdbId);
          if (!dupes) {
            dupes = new Set<number>();
            duplicateAbsoluteNumbersBySeries.set(row.seriesTvdbId, dupes);
          }
          dupes.add(row.absoluteEpisodeNumber);
        } else {
          seen.add(row.absoluteEpisodeNumber);
        }
      }
    }
  }
  for (const [tvdbId, eps] of episodesBySeries) {
    seasonRuntimesBySeries.set(tvdbId, buildSeasonConsistentRuntimes(eps, tolerancePercent));
  }

  // 2. Batched non-expired TvdbSeries aliases (no episode join) + cached shows.json aliases.
  const now = new Date();
  for (const chunk of idChunks) {
    const tvdbRows = await prisma.tvdbSeries.findMany({
      where: { id: { in: chunk }, expiresAt: { gt: now } },
      select: { id: true, name: true, germanName: true, aliases: true },
    });
    for (const row of tvdbRows) {
      const names = [row.germanName, row.name, ...parseTvdbAliasNames(row.aliases)].filter(
        (v): v is string => Boolean(v && v.trim())
      );
      if (names.length > 0) extraAliasesBySeries.set(row.id, names);
    }
  }

  await Promise.all(
    uniqueIds.map(async (tvdbId) => {
      try {
        const local = await readBundledLocalShow(tvdbId);
        if (!local) return;
        const existing = extraAliasesBySeries.get(tvdbId) ?? [];
        const localNames = [
          local.germanName,
          local.name,
          ...local.aliases.map((a) => a.name),
        ].filter((v): v is string => Boolean(v && v.trim()));
        extraAliasesBySeries.set(tvdbId, [...existing, ...localNames]);
      } catch {
        /* Bundled shows.json lookup is optional. */
      }
    })
  );

  // 3. Process-wide ruleset topics (verified single-series topics only).
  await ensureRulesetsLoaded().catch(() => {});
  for (const tvdbId of uniqueIds) {
    const topics = verifiedRuleTopics({
      id: tvdbId,
      name: "",
      germanName: null,
      aliases: [],
      episodes: [],
    });
    if (topics.length > 0) ruleTopicsBySeries.set(tvdbId, topics);
  }

  return {
    seasonRuntimesBySeries,
    hasExplicitAbsoluteNumbersBySeries,
    duplicateAbsoluteNumbersBySeries,
    extraAliasesBySeries,
    ruleTopicsBySeries,
  };
}

/** Build deduplicated series catalogue search terms (verified rule topics first, capped at 6). */
export function buildSeriesAvailabilitySearchTerms(
  title: string,
  arrAliases: readonly string[],
  extraAliases: readonly string[],
  ruleTopics: readonly string[]
): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of [...ruleTopics, title, ...arrAliases, ...extraAliases]) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLocaleLowerCase("de-DE");
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(trimmed);
    if (terms.length >= MAX_SERIES_AVAILABILITY_SEARCH_TERMS) break;
  }
  return terms;
}
