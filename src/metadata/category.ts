import { prisma } from "@/lib/db";
import { writesEnabled } from "@/lib/write-gate";
import { getTmdbApiKey, lookupMultiCategory } from "@/metadata/tmdb";
import type { TmdbMultiSearchOutcome } from "@/metadata/tmdb/client";

export type CategoryType = "movie" | "tv" | "unknown";

/** Confirmed movie/tv topic classifications remain valid for 30 days. */
export const TOPIC_CATEGORY_POSITIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Confirmed TMDB misses expire after 1 hour so newly listed titles recover automatically. */
export const TOPIC_CATEGORY_NEGATIVE_TTL_MS = 60 * 60 * 1000;
const MAX_CATEGORY_LOOKUP_CONCURRENCY = 4;
const MAX_UNCACHED_TOPICS_PER_BATCH = 25;

function isFreshTopicCategoryRow(
  row: { category: string; cachedAt: Date; expiresAt: Date | null },
  nowMs: number
): boolean {
  if (row.expiresAt !== null) {
    return row.expiresAt.getTime() > nowMs;
  }
  // Legacy rows created before `TopicCategory.expiresAt` existed: expire `"unknown"` immediately
  // to heal prior poisoning, while retaining confirmed `"movie"`/`"tv"` entries for 30 days.
  if (row.category !== "movie" && row.category !== "tv") return false;
  return row.cachedAt.getTime() + TOPIC_CATEGORY_POSITIVE_TTL_MS > nowMs;
}

async function persistCategoryOutcome(
  topic: string,
  outcome: TmdbMultiSearchOutcome,
  nowMs: number
): Promise<void> {
  if (!writesEnabled()) return;
  // Never persist unconfigured or transient-error outcomes, preventing permanent cache poisoning.
  if (outcome.status !== "hit" && outcome.status !== "miss") return;
  const ttlMs =
    outcome.status === "hit" ? TOPIC_CATEGORY_POSITIVE_TTL_MS : TOPIC_CATEGORY_NEGATIVE_TTL_MS;
  const cachedAt = new Date(nowMs);
  const expiresAt = new Date(nowMs + ttlMs);
  await prisma.topicCategory.upsert({
    where: { topic },
    create: {
      topic,
      category: outcome.mediaType,
      tmdbId: outcome.tmdbId,
      cachedAt,
      expiresAt,
    },
    update: {
      category: outcome.mediaType,
      tmdbId: outcome.tmdbId,
      cachedAt,
      expiresAt,
    },
  });
}

/**
 * Get the category (`movie`/`tv`/`unknown`) for a catalogue topic using TTL-aware DB cache +
 * TMDB multi-search fallback. Unconfigured TMDB or transient failures never write to the DB.
 */
export async function getCategoryForTopic(topic: string): Promise<CategoryType> {
  const trimmed = topic.trim();
  if (!trimmed) return "unknown";

  const nowMs = Date.now();
  const cached = await prisma.topicCategory.findUnique({ where: { topic: trimmed } });
  if (cached && isFreshTopicCategoryRow(cached, nowMs)) {
    return cached.category as CategoryType;
  }

  const outcome = await lookupMultiCategory(trimmed);
  await persistCategoryOutcome(trimmed, outcome, Date.now());
  return outcome.mediaType;
}

/**
 * Batch-resolve categories for catalogue topics with bounded TMDB concurrency and lookup budget.
 * Topics beyond the per-call budget or queried without a TMDB key return `"unknown"` without
 * writing to the database.
 */
export async function getCategoriesForTopics(topics: string[]): Promise<Map<string, CategoryType>> {
  const uniqueTopics = [...new Set(topics.map((t) => t.trim()).filter(Boolean))];
  const categoryMap = new Map<string, CategoryType>();
  if (uniqueTopics.length === 0) return categoryMap;

  const nowMs = Date.now();
  const cachedEntries = await prisma.topicCategory.findMany({
    where: { topic: { in: uniqueTopics } },
  });
  for (const entry of cachedEntries) {
    if (isFreshTopicCategoryRow(entry, nowMs)) {
      categoryMap.set(entry.topic, entry.category as CategoryType);
    }
  }

  const uncachedTopics = uniqueTopics.filter((t) => !categoryMap.has(t));
  if (uncachedTopics.length === 0) return categoryMap;

  // Short-circuit when TMDB is unconfigured so zero HTTP calls and zero DB writes occur.
  if (!(await getTmdbApiKey())) {
    for (const topic of uncachedTopics) {
      categoryMap.set(topic, "unknown");
    }
    return categoryMap;
  }

  const budgetedTopics = uncachedTopics.slice(0, MAX_UNCACHED_TOPICS_PER_BATCH);
  for (const overflowTopic of uncachedTopics.slice(MAX_UNCACHED_TOPICS_PER_BATCH)) {
    categoryMap.set(overflowTopic, "unknown");
  }

  const outcomes: Array<{ topic: string; outcome: TmdbMultiSearchOutcome }> = [];
  let cursor = 0;
  const workerCount = Math.min(MAX_CATEGORY_LOOKUP_CONCURRENCY, budgetedTopics.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= budgetedTopics.length) return;
        const topic = budgetedTopics[idx];
        const outcome = await lookupMultiCategory(topic);
        outcomes.push({ topic, outcome });
      }
    })
  );

  const persistNow = Date.now();
  for (const { topic, outcome } of outcomes) {
    await persistCategoryOutcome(topic, outcome, persistNow);
    categoryMap.set(topic, outcome.mediaType);
  }
  return categoryMap;
}
