import { z } from "zod";
import { describeError, logger } from "@/lib/logger";
import type { RequestBudgetLike } from "@/types/budget";
import type { createReadOnlyArrJsonClient } from "@/lib/read-only-arr-client";

type ReadOnlyArrClient = ReturnType<typeof createReadOnlyArrJsonClient>;

const MAX_CUTOFF_PAGES = 10;
const CUTOFF_PAGE_SIZE = 250;

export interface ArrCutoffFileInfo {
  currentQuality: string | null;
  currentLanguages: string[];
}

const tagRowSchema = z.object({
  id: z.number().int().nonnegative(),
  label: z.string().trim().min(1).max(128),
});

const fileMetaSchema = z
  .object({
    quality: z
      .object({
        quality: z.object({ name: z.string().trim().min(1).max(128).optional() }).optional(),
      })
      .nullish(),
    languages: z
      .array(z.object({ name: z.string().trim().min(1).max(64).optional() }))
      .max(32)
      .nullish(),
    language: z.object({ name: z.string().trim().min(1).max(64).optional() }).nullish(),
  })
  .nullish();

export function extractArrFileMeta(rawFile: unknown): ArrCutoffFileInfo {
  const parsed = fileMetaSchema.safeParse(rawFile);
  if (!parsed.success || !parsed.data) {
    return { currentQuality: null, currentLanguages: [] };
  }
  const currentQuality = parsed.data.quality?.quality?.name?.trim() || null;
  const languages = new Set<string>();
  for (const entry of parsed.data.languages ?? []) {
    const name = entry.name?.trim();
    if (name) languages.add(name);
  }
  const singleLang = parsed.data.language?.name?.trim();
  if (singleLang) languages.add(singleLang);
  return { currentQuality, currentLanguages: [...languages] };
}

/** Resolve numeric Arr tag IDs to human-readable labels via `GET api/v3/tag` (fail-soft). */
export async function fetchArrTagMap(
  client: ReadOnlyArrClient,
  provider: "sonarr" | "radarr",
  budget: RequestBudgetLike
): Promise<Map<number, string>> {
  const tags = new Map<number, string>();
  try {
    const payload = await client("api/v3/tag", undefined, { requestBudget: budget });
    if (!Array.isArray(payload)) return tags;
    for (const row of payload) {
      const parsed = tagRowSchema.safeParse(row);
      if (parsed.success) tags.set(parsed.data.id, parsed.data.label);
    }
  } catch (error) {
    logger.warn(
      provider === "sonarr" ? "Sonarr" : "Radarr",
      "Tag lookup unavailable; continuing without tag labels",
      { provider, ...describeError(error) }
    );
  }
  return tags;
}

export function resolveArrTagLabels(
  tagIds: readonly number[] | null | undefined,
  tagMap: ReadonlyMap<number, string>
): string[] {
  if (!tagIds || tagIds.length === 0) return [];
  const labels = new Set<string>();
  for (const id of tagIds) {
    const label = tagMap.get(id);
    if (label) labels.add(label);
  }
  return [...labels].sort((a, b) => a.localeCompare(b, "de"));
}

const cutoffPageSchema = z.object({
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().optional(),
  totalRecords: z.number().int().nonnegative().optional(),
  records: z.array(z.unknown()).max(1000).optional(),
});

/**
 * Fetch paginated cutoff-unmet Sonarr episodes via `GET api/v3/wanted/cutoff` (fail-soft).
 * Returns a map keyed by `sonarrEpisodeId`.
 */
export async function fetchSonarrCutoffUnmetMap(
  client: ReadOnlyArrClient,
  budget: RequestBudgetLike
): Promise<Map<number, ArrCutoffFileInfo>> {
  const result = new Map<number, ArrCutoffFileInfo>();
  try {
    for (let page = 1; page <= MAX_CUTOFF_PAGES; page++) {
      const payload = await client(
        "api/v3/wanted/cutoff",
        new URLSearchParams({
          page: String(page),
          pageSize: String(CUTOFF_PAGE_SIZE),
          includeEpisodeFile: "true",
        }),
        { requestBudget: budget }
      );
      const parsed = cutoffPageSchema.safeParse(payload);
      if (!parsed.success || !parsed.data.records || parsed.data.records.length === 0) break;
      for (const row of parsed.data.records) {
        const record = z
          .object({
            id: z.number().int().positive(),
            episodeFile: z.unknown().optional(),
          })
          .safeParse(row);
        if (!record.success) continue;
        result.set(record.data.id, extractArrFileMeta(record.data.episodeFile));
      }
      const total = parsed.data.totalRecords ?? 0;
      if (parsed.data.records.length < CUTOFF_PAGE_SIZE || page * CUTOFF_PAGE_SIZE >= total) {
        break;
      }
    }
  } catch (error) {
    logger.warn("Sonarr", "Cutoff-unmet lookup unavailable; continuing without upgrade flags", {
      provider: "sonarr",
      ...describeError(error),
    });
  }
  return result;
}

/**
 * Fetch paginated cutoff-unmet Radarr movies via `GET api/v3/wanted/cutoff` (fail-soft).
 * Returns a map keyed by `tmdbId` (and falls back to matching via `radarrId` if `tmdbId` omitted).
 */
export async function fetchRadarrCutoffUnmetMap(
  client: ReadOnlyArrClient,
  budget: RequestBudgetLike
): Promise<{
  byTmdbId: Map<number, ArrCutoffFileInfo>;
  byRadarrId: Map<number, ArrCutoffFileInfo>;
}> {
  const byTmdbId = new Map<number, ArrCutoffFileInfo>();
  const byRadarrId = new Map<number, ArrCutoffFileInfo>();
  try {
    for (let page = 1; page <= MAX_CUTOFF_PAGES; page++) {
      const payload = await client(
        "api/v3/wanted/cutoff",
        new URLSearchParams({
          page: String(page),
          pageSize: String(CUTOFF_PAGE_SIZE),
        }),
        { requestBudget: budget }
      );
      const parsed = cutoffPageSchema.safeParse(payload);
      if (!parsed.success || !parsed.data.records || parsed.data.records.length === 0) break;
      for (const row of parsed.data.records) {
        const record = z
          .object({
            id: z.number().int().positive().optional(),
            tmdbId: z.number().int().positive().optional(),
            movieFile: z.unknown().optional(),
          })
          .safeParse(row);
        if (!record.success) continue;
        const meta = extractArrFileMeta(record.data.movieFile);
        if (record.data.tmdbId) byTmdbId.set(record.data.tmdbId, meta);
        if (record.data.id) byRadarrId.set(record.data.id, meta);
      }
      const total = parsed.data.totalRecords ?? 0;
      if (parsed.data.records.length < CUTOFF_PAGE_SIZE || page * CUTOFF_PAGE_SIZE >= total) {
        break;
      }
    }
  } catch (error) {
    logger.warn("Radarr", "Cutoff-unmet lookup unavailable; continuing without upgrade flags", {
      provider: "radarr",
      ...describeError(error),
    });
  }
  return { byTmdbId, byRadarrId };
}
