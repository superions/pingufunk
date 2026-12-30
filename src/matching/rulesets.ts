import { PRODUCT_NAME } from "@/lib/brand";
import { promises as fs } from "fs";
import path from "path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { fetchWithRetry } from "@/lib/fetch-retry";
import type { HttpRequestBudget } from "@/lib/fetch-retry";
import { assertValidTargetUrlForPolicy } from "@/lib/ip-safety";
import { readBoundedProviderJson } from "@/lib/bounded-provider-json";
import { getDatabaseCacheScope } from "@/lib/database-identity";
import { getRulesetsUrl } from "@/lib/env";
import { describeError, logger } from "@/lib/logger";
import { createProcessSingleton } from "@/lib/process-singleton";
import { MatchingStrategy } from "@/types";
import type { Ruleset, TvdbData } from "@/types";
import type { ContentSearchFn } from "@/types/provider";
import {
  getGeneratedRulesets,
  generateRulesetForShow,
  getGeneratedRulesetByTvdbId,
} from "@/matching/ruleset-generator";
import { normalizeMatchText } from "./title-normalize";

interface RulesetsGlobalState {
  loadedDatabaseIdentity: string | null;
  rulesetsByTopic: Map<string, Ruleset[]>;
  generatedRulesetsByTopic: Map<string, Ruleset[]>;
  lastFetchTime: number;
  activeSource: { kind: "bundled" | "configured"; sha256: string } | null;
  loading: Promise<void> | null;
  initPromise: Promise<void> | null;
}

/**
 * Process-wide ruleset cache shared across Next.js server chunks (API routes, Newznab,
 * inventory, match-explain). Binds to `getDatabaseIdentity()` (supporting `DATABASE_URL_FILE`)
 * so disposable test databases auto-reset without clearing on `clearMetadataCaches()`.
 */
function getRulesetsState(): RulesetsGlobalState {
  const currentDbScope = getDatabaseCacheScope();
  const state = createProcessSingleton<RulesetsGlobalState>("matching.rulesets", () => ({
    loadedDatabaseIdentity: currentDbScope,
    rulesetsByTopic: new Map(),
    generatedRulesetsByTopic: new Map(),
    lastFetchTime: 0,
    activeSource: null,
    loading: null,
    initPromise: null,
  }));
  if (state.loadedDatabaseIdentity !== currentDbScope) {
    state.loadedDatabaseIdentity = currentDbScope;
    state.rulesetsByTopic = new Map();
    state.generatedRulesetsByTopic = new Map();
    state.lastFetchTime = 0;
    state.activeSource = null;
    state.loading = null;
    state.initPromise = null;
  }
  return state;
}

const REFRESH_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

const rulesetSchema = z.object({
  id: z.number().int(),
  mediaId: z.number().int(),
  topic: z.string().min(1),
  priority: z.number().int(),
  filters: z.string().refine((value) => {
    try {
      return Array.isArray(JSON.parse(value));
    } catch {
      return false;
    }
  }),
  titleRegexRules: z.string().refine((value) => {
    try {
      return Array.isArray(JSON.parse(value));
    } catch {
      return false;
    }
  }),
  episodeRegex: z.string().nullable(),
  seasonRegex: z.string().nullable(),
  matchingStrategy: z.enum(MatchingStrategy),
  media: z.object({
    media_id: z.number().int(),
    media_name: z.string(),
    media_type: z.string(),
    media_tvdbId: z.number().int().positive().nullable(),
    media_tmdbId: z.number().int().nullable(),
    media_imdbId: z.string().nullable(),
  }),
});
const catalogueSchema = z.array(rulesetSchema).max(10_000);

function normalizeLegacyRulesetFilters(rawFilters: string): string {
  try {
    const parsed: unknown = JSON.parse(rawFilters);
    if (!Array.isArray(parsed)) return rawFilters;
    let changed = false;
    const normalized = parsed.map((entry: unknown) => {
      if (
        entry &&
        typeof entry === "object" &&
        (entry as { type?: unknown }).type === "LowerThan"
      ) {
        changed = true;
        return { ...(entry as Record<string, unknown>), type: "LessThan" };
      }
      return entry;
    });
    return changed ? JSON.stringify(normalized) : rawFilters;
  } catch {
    return rawFilters;
  }
}

/**
 * Normalize bundled/remote ruleset entries so `mediaId` carries the canonical TVDB ID
 * (`media.media_tvdbId` rather than the internal seed table row ID) and legacy filter
 * aliases such as `"LowerThan"` map cleanly to `"LessThan"`.
 */
function normalizeLoadedRuleset(ruleset: Ruleset): Ruleset {
  const canonicalTvdbId = ruleset.media?.media_tvdbId ?? ruleset.mediaId;
  const normalizedFilters = normalizeLegacyRulesetFilters(ruleset.filters);
  if (canonicalTvdbId === ruleset.mediaId && normalizedFilters === ruleset.filters) {
    return ruleset;
  }
  return {
    ...ruleset,
    mediaId: canonicalTvdbId,
    filters: normalizedFilters,
  };
}

/** Bind response caches to external and generated rules, including refreshes. */
export function getRulesetContext(): string {
  const state = getRulesetsState();
  return createHash("sha256")
    .update(
      JSON.stringify([
        state.activeSource,
        [...state.rulesetsByTopic],
        [...state.generatedRulesetsByTopic],
      ])
    )
    .digest("hex");
}

async function fetchFromGitHub(budget?: HttpRequestBudget): Promise<Ruleset[] | null> {
  try {
    const configured = getRulesetsUrl();
    if (!configured) return null;
    const url = assertValidTargetUrlForPolicy(configured, "public");
    if (url.hash) throw new Error("Invalid ruleset source");
    const deadlineAt = budget?.deadlineAt ?? Date.now() + 15_000;
    const response = await fetchWithRetry(
      url.href,
      {
        headers: { "User-Agent": PRODUCT_NAME },
      },
      { deadlineAt, requestBudget: budget, networkPolicy: "public" }
    );

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      logger.warn("Rulesets", "Configured source unavailable; using bundled rules");
      return null;
    }

    const rulesets = catalogueSchema
      .parse(await readBoundedProviderJson(response, deadlineAt, 8 * 1024 * 1024))
      .map(normalizeLoadedRuleset);
    getRulesetsState().activeSource = {
      kind: "configured",
      sha256: createHash("sha256").update(JSON.stringify(rulesets)).digest("hex"),
    };
    return rulesets;
  } catch (error) {
    logger.warn(
      "Rulesets",
      "Configured source unavailable; using bundled rules",
      describeError(error)
    );
    return null;
  }
}

async function loadFromLocalFile(): Promise<Ruleset[]> {
  const rulesetsPath = path.join(process.cwd(), "data", "rulesets.json");
  const fileContent = await fs.readFile(rulesetsPath, "utf-8");
  const rulesets = catalogueSchema.parse(JSON.parse(fileContent)).map(normalizeLoadedRuleset);
  getRulesetsState().activeSource = {
    kind: "bundled",
    sha256: createHash("sha256").update(JSON.stringify(rulesets)).digest("hex"),
  };
  logger.info("Rulesets", `Loaded ${rulesets.length} rulesets from local file`);
  return rulesets;
}

function indexRulesets(allRulesets: Ruleset[]): void {
  const state = getRulesetsState();
  // Clear and rebuild the normalized topic map
  state.rulesetsByTopic = new Map();

  // Group rulesets by normalized topic key so case/umlaut/whitespace differences still resolve
  for (const ruleset of allRulesets) {
    const key = normalizeMatchText(ruleset.topic);
    if (!key) continue;
    const existing = state.rulesetsByTopic.get(key) || [];
    existing.push(ruleset);
    state.rulesetsByTopic.set(key, existing);
  }

  // Sort each topic's rulesets by priority
  for (const [key, rulesets] of state.rulesetsByTopic) {
    state.rulesetsByTopic.set(
      key,
      rulesets.sort((a, b) => a.priority - b.priority)
    );
  }

  logger.info(
    "Rulesets",
    `Indexed ${allRulesets.length} rulesets for ${state.rulesetsByTopic.size} topics`
  );
}

function loadRulesets(): Promise<void> {
  const state = getRulesetsState();
  if (!state.loading) {
    state.loading = loadRulesetSnapshot().finally(() => {
      state.loading = null;
    });
  }
  return state.loading;
}

async function loadRulesetSnapshot(budget?: HttpRequestBudget): Promise<void> {
  try {
    // Bundled rules are pinned to the image. Remote updates require explicit opt-in via RULESETS_URL.
    const configuredUrl = getRulesetsUrl();
    let allRulesets = configuredUrl ? await fetchFromGitHub(budget) : null;
    if (budget && Date.now() >= budget.deadlineAt) throw new Error("Search deadline exceeded");

    if (!allRulesets) {
      if (configuredUrl) {
        logger.warn("Rulesets", "Falling back to local file after remote ruleset failure");
      }
      allRulesets = await loadFromLocalFile();
    }

    indexRulesets(allRulesets);

    // Also load generated rulesets from database
    await loadGeneratedRulesets();

    getRulesetsState().lastFetchTime = Date.now();
  } catch (error) {
    logger.error("Rulesets", "Error loading rulesets", describeError(error));
    if (budget) throw new Error("Rules unavailable within search budget");
  }
}

function compareRulesetPriority(a: Ruleset, b: Ruleset): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  const aKey = a.dbId ?? String(a.id);
  const bKey = b.dbId ?? String(b.id);
  return aKey.localeCompare(bKey);
}

export async function loadGeneratedRulesets(): Promise<void> {
  const state = getRulesetsState();
  try {
    const generated = await getGeneratedRulesets();
    state.generatedRulesetsByTopic = new Map();

    for (const ruleset of generated) {
      const normalized = normalizeLoadedRuleset(ruleset);
      const key = normalizeMatchText(normalized.topic);
      if (!key) continue;
      const existing = state.generatedRulesetsByTopic.get(key) || [];
      existing.push(normalized);
      state.generatedRulesetsByTopic.set(key, existing);
    }

    for (const [key, rulesets] of state.generatedRulesetsByTopic) {
      state.generatedRulesetsByTopic.set(key, rulesets.sort(compareRulesetPriority));
    }

    if (generated.length > 0) {
      logger.info(
        "Rulesets",
        `Loaded ${generated.length} generated rulesets for ${state.generatedRulesetsByTopic.size} topics`
      );
    }
  } catch (error) {
    // Preserve last-known-good generated rulesets in memory on transient DB failure.
    logger.warn("Rulesets", "Error loading generated rulesets", describeError(error));
    throw new Error("Generated rules unavailable");
  }
}

/** Reset in-memory rulesets snapshots so the next lookup reloads bundled and generated rules. */
export function clearRulesetsMemoryCache(): void {
  const state = getRulesetsState();
  state.rulesetsByTopic = new Map();
  state.generatedRulesetsByTopic = new Map();
  state.lastFetchTime = 0;
  state.activeSource = null;
}

function needsPeriodicRemoteRefresh(state: RulesetsGlobalState, now = Date.now()): boolean {
  // Static bundled data/rulesets.json never changes at runtime; only re-fetch when RULESETS_URL is set.
  if (!getRulesetsUrl()) return false;
  return now - state.lastFetchTime > REFRESH_INTERVAL_MS;
}

async function refreshRulesetsIfNeeded(): Promise<void> {
  const state = getRulesetsState();
  if (needsPeriodicRemoteRefresh(state)) {
    logger.info("Rulesets", "Refreshing remote rulesets (hourly update)");
    await loadRulesets();
  }
}

export function getRulesetsForTopic(topic: string): Ruleset[] {
  const state = getRulesetsState();
  const key = normalizeMatchText(topic);
  if (!key) return [];
  // Check generated rulesets first (higher priority for user-specific matches)
  const generated = state.generatedRulesetsByTopic.get(key) || [];
  const external = state.rulesetsByTopic.get(key) || [];

  // Generated rulesets take priority, then external
  return [...generated, ...external];
}

export function getRulesetsForTopicAndTvdbId(topic: string, tvdbId: number): Ruleset[] {
  const topicRulesets = getRulesetsForTopic(topic);
  const filtered = topicRulesets.filter((r) => (r.media?.media_tvdbId ?? r.mediaId) === tvdbId);
  return filtered;
}

export function getAllTopics(): string[] {
  const state = getRulesetsState();
  // Return original display topics (preserving casing/umlauts) from both sources
  const topics = new Set<string>();
  for (const rulesets of state.rulesetsByTopic.values()) {
    for (const ruleset of rulesets) topics.add(ruleset.topic);
  }
  for (const rulesets of state.generatedRulesetsByTopic.values()) {
    for (const ruleset of rulesets) topics.add(ruleset.topic);
  }
  return [...topics];
}

/** Return a read-only snapshot of all loaded bundled/configured rulesets sorted by topic & priority. */
export function getBundledRulesets(): Ruleset[] {
  const state = getRulesetsState();
  const list: Ruleset[] = [];
  for (const rulesets of state.rulesetsByTopic.values()) {
    list.push(...rulesets);
  }
  return list.sort((a, b) => a.topic.localeCompare(b.topic) || compareRulesetPriority(a, b));
}

/**
 * Check if we have a ruleset for a TVDB ID (from any source)
 */
function hasRulesetForTvdbId(tvdbId: number): boolean {
  const state = getRulesetsState();
  // Check generated rulesets
  for (const rulesets of state.generatedRulesetsByTopic.values()) {
    if (rulesets.some((r) => r.media?.media_tvdbId === tvdbId)) {
      return true;
    }
  }

  // Check external rulesets
  for (const rulesets of state.rulesetsByTopic.values()) {
    if (rulesets.some((r) => r.media?.media_tvdbId === tvdbId)) {
      return true;
    }
  }

  return false;
}

/**
 * Add a generated ruleset to the in-memory cache, deduplicating strictly by ruleset identity
 * so sibling rulesets on the same `(tvdbId, topic)` remain intact and ordered by priority.
 */
function addGeneratedRuleset(ruleset: Ruleset): void {
  const state = getRulesetsState();
  const normalized = normalizeLoadedRuleset(ruleset);
  const key = normalizeMatchText(normalized.topic);
  if (!key) return;
  const existing = (state.generatedRulesetsByTopic.get(key) || []).filter((entry) =>
    entry.dbId && normalized.dbId ? entry.dbId !== normalized.dbId : entry.id !== normalized.id
  );
  existing.push(normalized);
  existing.sort(compareRulesetPriority);
  state.generatedRulesetsByTopic.set(key, existing);
  logger.info("Rulesets", `Added generated ruleset for topic "${normalized.topic}"`);
}

/**
 * Get or generate a ruleset for a show
 * This is the main entry point for auto-generating rulesets
 */
export async function getOrGenerateRulesetForShow(
  tvdbId: number,
  showInfo: TvdbData,
  budget?: HttpRequestBudget,
  searchContent?: ContentSearchFn
): Promise<Ruleset | null> {
  // First check if we already have a ruleset (external or generated)
  if (hasRulesetForTvdbId(tvdbId)) {
    logger.info("Rulesets", `Already have ruleset for TVDB ${tvdbId}`);
    return null; // Return null to indicate existing ruleset should be used
  }

  // Check if we have a generated ruleset in database
  const existingGenerated = await getGeneratedRulesetByTvdbId(tvdbId);
  if (existingGenerated) {
    // Add to cache if not already there
    addGeneratedRuleset(existingGenerated);
    return existingGenerated;
  }

  // Try to auto-generate a new ruleset
  logger.info("Rulesets", `No ruleset found for TVDB ${tvdbId}, attempting auto-generation...`);
  const generated = await generateRulesetForShow(tvdbId, showInfo, budget, searchContent);

  if (generated) {
    // Add to in-memory cache
    addGeneratedRuleset(generated);
    return generated;
  }

  return null;
}

function isRulesetsLoaded(): boolean {
  return getRulesetsState().rulesetsByTopic.size > 0;
}

export async function ensureRulesetsLoaded(budget?: HttpRequestBudget): Promise<void> {
  const state = getRulesetsState();
  if (isRulesetsLoaded()) {
    // Search callers do not launch a separate, unaccounted maintenance request.
    if (budget && needsPeriodicRemoteRefresh(state)) return loadRulesetSnapshot(budget);
    if (!budget)
      refreshRulesetsIfNeeded().catch((error) =>
        logger.error("Rulesets", "Failed to refresh rulesets", describeError(error))
      );
    return;
  }

  if (budget) return loadRulesetSnapshot(budget);

  if (!state.initPromise) {
    state.initPromise = loadRulesets().finally(() => {
      state.initPromise = null;
    });
  }

  await state.initPromise;
}
