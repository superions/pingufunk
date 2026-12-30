import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let configuredTmdbKey: string | null = "eyJsynthetic-category-token";

interface StoredTopicCategory {
  topic: string;
  category: string;
  tmdbId: number | null;
  cachedAt: Date;
  expiresAt: Date | null;
}

const topicStore = new Map<string, StoredTopicCategory>();

const prismaMocks = vi.hoisted(() => ({
  topicCategory: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    upsert: vi.fn(),
    create: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMocks,
}));

vi.mock("@/lib/settings", () => ({
  getSetting: async () => null,
  getCredentialSetting: async (key: string) => (key === "api.tmdb.key" ? configuredTmdbKey : null),
}));

import {
  getCategoriesForTopics,
  getCategoryForTopic,
  TOPIC_CATEGORY_NEGATIVE_TTL_MS,
  TOPIC_CATEGORY_POSITIVE_TTL_MS,
} from "./category";

beforeEach(() => {
  configuredTmdbKey = "eyJsynthetic-category-token";
  topicStore.clear();

  prismaMocks.topicCategory.findUnique.mockImplementation(
    async ({ where }: { where: { topic: string } }) => topicStore.get(where.topic) ?? null
  );
  prismaMocks.topicCategory.findMany.mockImplementation(
    async ({ where }: { where: { topic: { in: string[] } } }) =>
      where.topic.in
        .map((t) => topicStore.get(t))
        .filter((row): row is StoredTopicCategory => Boolean(row))
  );
  prismaMocks.topicCategory.upsert.mockImplementation(
    async ({
      where,
      create,
      update,
    }: {
      where: { topic: string };
      create: StoredTopicCategory;
      update: Partial<StoredTopicCategory>;
    }) => {
      const existing = topicStore.get(where.topic);
      const next: StoredTopicCategory = existing
        ? { ...existing, ...update, topic: where.topic }
        : { ...create };
      topicStore.set(where.topic, next);
      return next;
    }
  );
  prismaMocks.topicCategory.create.mockImplementation(async () => {
    throw new Error("TopicCategory must use race-free upsert, never create");
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("TopicCategory TTL, anti-poisoning and bounded batch lookups (R2.3)", () => {
  it("never persists unknown rows when TMDB is unconfigured or returns transient errors", async () => {
    const fetchSpy = vi.fn<typeof globalThis.fetch>(
      async () => new Response("Bad Gateway", { status: 502 })
    );
    vi.stubGlobal("fetch", fetchSpy);

    configuredTmdbKey = null;
    expect(await getCategoryForTopic("Tatort")).toBe("unknown");
    expect((await getCategoriesForTopics(["Tatort", "Polizeiruf 110"])).get("Tatort")).toBe(
      "unknown"
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(prismaMocks.topicCategory.upsert).not.toHaveBeenCalled();
    expect(topicStore.size).toBe(0);

    // Transient HTTP 502 also avoids poisoning the DB cache (even after fetchWithRetry retries).
    configuredTmdbKey = "eyJsynthetic-category-token";
    expect(await getCategoryForTopic("Tatort")).toBe("unknown");
    expect(fetchSpy).toHaveBeenCalled();
    expect(prismaMocks.topicCategory.upsert).not.toHaveBeenCalled();
    expect(topicStore.size).toBe(0);
  });

  it("persists confirmed movie/tv hits with 30d TTL, confirmed misses with 1h TTL, and re-fetches expired or poisoned legacy rows", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const q = new URL(String(input)).searchParams.get("query");
        if (q === "Tatort") {
          return Response.json({ results: [{ id: 101, media_type: "tv", name: "Tatort" }] });
        }
        if (q === "Healed Show") {
          return Response.json({
            results: [{ id: 202, media_type: "movie", title: "Healed Show" }],
          });
        }
        return Response.json({ results: [{ id: 99, media_type: "person", name: "Someone" }] });
      })
    );

    const beforeHit = Date.now();
    expect(await getCategoryForTopic("Tatort")).toBe("tv");
    const hitRow = topicStore.get("Tatort");
    expect(hitRow?.category).toBe("tv");
    expect(hitRow?.tmdbId).toBe(101);
    expect(hitRow?.expiresAt).not.toBeNull();
    const hitTtl = hitRow!.expiresAt!.getTime() - hitRow!.cachedAt.getTime();
    expect(hitTtl).toBe(TOPIC_CATEGORY_POSITIVE_TTL_MS);
    expect(hitRow!.cachedAt.getTime()).toBeGreaterThanOrEqual(beforeHit);

    expect(await getCategoryForTopic("Unbekannte Sendung")).toBe("unknown");
    const missRow = topicStore.get("Unbekannte Sendung");
    expect(missRow?.category).toBe("unknown");
    expect(missRow?.expiresAt).not.toBeNull();
    const missTtl = missRow!.expiresAt!.getTime() - missRow!.cachedAt.getTime();
    expect(missTtl).toBe(TOPIC_CATEGORY_NEGATIVE_TTL_MS);

    // Seed a legacy poisoned "unknown" row (expiresAt = null) and an expired positive row.
    topicStore.set("Healed Show", {
      topic: "Healed Show",
      category: "unknown",
      tmdbId: null,
      cachedAt: new Date(Date.now() - 10_000),
      expiresAt: null,
    });
    expect(await getCategoryForTopic("Healed Show")).toBe("movie");
    expect(topicStore.get("Healed Show")?.category).toBe("movie");
    expect(topicStore.get("Healed Show")?.expiresAt).not.toBeNull();

    // Fresh cached entry is returned without calling TMDB again.
    const fetchSpy = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetchSpy);
    expect(await getCategoryForTopic("Tatort")).toBe("tv");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Expire "Tatort" -> triggers refresh via upsert.
    topicStore.set("Tatort", {
      ...topicStore.get("Tatort")!,
      expiresAt: new Date(Date.now() - 1_000),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ results: [{ id: 101, media_type: "tv", name: "Tatort" }] })
      )
    );
    expect(await getCategoryForTopic("Tatort")).toBe("tv");
    expect(topicStore.get("Tatort")!.expiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("caps per-batch lookup budget and bounds concurrency in getCategoriesForTopics", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let totalLookups = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        totalLookups++;
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        const q = new URL(String(input)).searchParams.get("query") ?? "";
        const id = Number(q.replace(/\D+/g, "")) || 1;
        return Response.json({ results: [{ id, media_type: "tv", name: q }] });
      })
    );

    const topics = Array.from({ length: 32 }, (_, idx) => `Topic ${idx + 1}`);
    const result = await getCategoriesForTopics(topics);

    expect(result.size).toBe(32);
    expect(totalLookups).toBe(25);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(result.get("Topic 1")).toBe("tv");
    expect(result.get("Topic 25")).toBe("tv");
    // Overflow beyond budget returns "unknown" without poisoning DB.
    expect(result.get("Topic 26")).toBe("unknown");
    expect(topicStore.has("Topic 26")).toBe(false);
    expect(topicStore.size).toBe(25);
  });
});
