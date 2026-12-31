import { prisma } from "@/lib/db";
import { isPrismaErrorCode } from "@/lib/errors";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { describeError, logger } from "@/lib/logger";
import { writesEnabled } from "@/lib/write-gate";
import { searchMultiChecked } from "@/metadata/tmdb";
import { getTmdbApiKey } from "@/metadata/tmdb/client";

export type CategoryType = "movie" | "tv" | "unknown";

const KNOWN_CATEGORY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const UNKNOWN_CATEGORY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (authoritative misses only)
const MAX_CONCURRENT_TOPIC_LOOKUPS = 4;
const MAX_UNCACHED_TOPIC_LOOKUPS_PER_CALL = 20;

function isFreshCategoryEntry(entry: { category: string; cachedAt: Date }, nowMs: number): boolean {
  const ttlMs = entry.category === "unknown" ? UNKNOWN_CATEGORY_TTL_MS : KNOWN_CATEGORY_TTL_MS;
  return nowMs - entry.cachedAt.getTime() < ttlMs;
}

async function persistTopicCategory(
  topic: string,
  category: CategoryType,
  tmdbId: number | null
): Promise<void> {
  if (!writesEnabled()) return;
  const now = new Date();
  try {
    await prisma.topicCategory.upsert({
      where: { topic },
      update: { category, tmdbId, cachedAt: now },
      create: { topic, category, tmdbId, cachedAt: now },
    });
  } catch (error) {
    // Concurrent first-time upserts on the same unique `topic` can race with P2002; retry update.
    if (isPrismaErrorCode(error, "P2002")) {
      try {
        await prisma.topicCategory.update({
          where: { topic },
          data: { category, tmdbId, cachedAt: now },
        });
        return;
      } catch (retryError) {
        logger.warn(
          "Metadata",
          "Failed to update TopicCategory cache row after P2002",
          describeError(retryError)
        );
        return;
      }
    }
    logger.warn("Metadata", "Failed to persist TopicCategory cache row", describeError(error));
  }
}

/**
 * Get the category (movie/tv/unknown) for a catalogue topic using TTL-bounded DB cache +
 * TMDB multi-search fallback. Never poisons cache with `"unknown"` when TMDB is unconfigured
 * or returns a transient error.
 */
export async function getCategoryForTopic(topic: string): Promise<CategoryType> {
  if (!topic) return "unknown";

  const nowMs = Date.now();
  const cached = await prisma.topicCategory.findUnique({ where: { topic } });
  if (cached && isFreshCategoryEntry(cached, nowMs)) {
    return cached.category as CategoryType;
  }

  const result = await searchMultiChecked(topic);
  if (result.authoritative) {
    await persistTopicCategory(topic, result.mediaType, result.tmdbId);
    return result.mediaType;
  }
  // Preserve stale known ("movie"/"tv") badge on transient refresh errors instead of flapping.
  if (cached && cached.category !== "unknown") {
    return cached.category as CategoryType;
  }
  return result.mediaType;
}

export async function getCategoriesForTopics(topics: string[]): Promise<Map<string, CategoryType>> {
  const uniqueTopics = [...new Set(topics.filter(Boolean))];
  const categoryMap = new Map<string, CategoryType>();
  if (uniqueTopics.length === 0) return categoryMap;

  const nowMs = Date.now();
  const cachedEntries = await prisma.topicCategory.findMany({
    where: { topic: { in: uniqueTopics } },
  });
  const staleKnownMap = new Map<string, CategoryType>();
  for (const entry of cachedEntries) {
    if (isFreshCategoryEntry(entry, nowMs)) {
      categoryMap.set(entry.topic, entry.category as CategoryType);
    } else if (entry.category !== "unknown") {
      staleKnownMap.set(entry.topic, entry.category as CategoryType);
    }
  }

  const uncachedTopics = uniqueTopics.filter((t) => !categoryMap.has(t));
  if (uncachedTopics.length === 0) return categoryMap;

  // Avoid poisoning DB or firing loops when no TMDB read token is configured.
  if (!(await getTmdbApiKey())) {
    for (const topic of uncachedTopics) {
      categoryMap.set(topic, staleKnownMap.get(topic) ?? "unknown");
    }
    return categoryMap;
  }

  const budget = new HttpRequestBudget(MAX_UNCACHED_TOPIC_LOOKUPS_PER_CALL, 8_000);
  const topicsToLookup = uncachedTopics.slice(0, MAX_UNCACHED_TOPIC_LOOKUPS_PER_CALL);
  const overflowTopics = uncachedTopics.slice(MAX_UNCACHED_TOPIC_LOOKUPS_PER_CALL);
  for (const topic of overflowTopics) {
    categoryMap.set(topic, staleKnownMap.get(topic) ?? "unknown");
  }

  const results: Array<{
    topic: string;
    mediaType: CategoryType;
    tmdbId: number | null;
    authoritative: boolean;
  }> = [];

  let cursor = 0;
  const workerCount = Math.min(MAX_CONCURRENT_TOPIC_LOOKUPS, topicsToLookup.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < topicsToLookup.length) {
        const index = cursor++;
        const topic = topicsToLookup[index];
        if (budget.remainingAttempts <= 0 || Date.now() >= budget.deadlineAt) {
          results.push({ topic, mediaType: "unknown", tmdbId: null, authoritative: false });
          continue;
        }
        const checked = await searchMultiChecked(topic, budget);
        results.push({ topic, ...checked });
      }
    })
  );

  for (const r of results) {
    if (r.authoritative) {
      categoryMap.set(r.topic, r.mediaType);
      if (writesEnabled()) {
        await persistTopicCategory(r.topic, r.mediaType, r.tmdbId);
      }
    } else {
      categoryMap.set(r.topic, staleKnownMap.get(r.topic) ?? r.mediaType);
    }
  }

  return categoryMap;
}
