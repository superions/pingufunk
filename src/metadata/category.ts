import { prisma } from "@/lib/db";
import { writesEnabled } from "@/lib/write-gate";
import { searchMulti } from "@/services/tmdb";

export type CategoryType = "movie" | "tv" | "unknown";

/** Get the category (movie/tv/unknown) for a catalogue topic using DB cache + TMDB multi-search fallback. */
export async function getCategoryForTopic(topic: string): Promise<CategoryType> {
  if (!topic) return "unknown";

  const cached = await prisma.topicCategory.findUnique({ where: { topic } });
  if (cached) return cached.category as CategoryType;

  const result = await searchMulti(topic);
  if (writesEnabled()) {
    await prisma.topicCategory.create({
      data: { topic, category: result.mediaType, tmdbId: result.tmdbId },
    });
  }
  return result.mediaType;
}

export async function getCategoriesForTopics(topics: string[]): Promise<Map<string, CategoryType>> {
  const uniqueTopics = [...new Set(topics.filter(Boolean))];
  const categoryMap = new Map<string, CategoryType>();

  const cachedEntries = await prisma.topicCategory.findMany({
    where: { topic: { in: uniqueTopics } },
  });
  for (const entry of cachedEntries) {
    categoryMap.set(entry.topic, entry.category as CategoryType);
  }

  const uncachedTopics = uniqueTopics.filter((t) => !categoryMap.has(t));
  const tmdbResults = await Promise.all(
    uncachedTopics.map(async (topic) => {
      const result = await searchMulti(topic);
      return { topic, ...result };
    })
  );

  for (const r of tmdbResults) {
    if (!writesEnabled()) break;
    await prisma.topicCategory.upsert({
      where: { topic: r.topic },
      update: {},
      create: { topic: r.topic, category: r.mediaType, tmdbId: r.tmdbId },
    });
  }

  for (const result of tmdbResults) {
    categoryMap.set(result.topic, result.mediaType);
  }
  return categoryMap;
}
