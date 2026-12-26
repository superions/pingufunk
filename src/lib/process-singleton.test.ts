import { afterEach, expect, it, vi } from "vitest";
import { createProcessSingleton } from "./process-singleton";
import { redactText, registerRuntimeSecret } from "./logger";
import { clearMetadataCaches } from "./cache";

vi.mock("@/lib/db", () => ({
  databaseProvider: "sqlite",
  prisma: { config: { findMany: vi.fn().mockResolvedValue([]) } },
}));

afterEach(() => {
  vi.restoreAllMocks();
});

it("returns the identical object instance across repeated lookups and isolates distinct names", () => {
  const name = `test.singleton.${Date.now()}.${Math.random()}`;
  const init = vi.fn(() => ({ count: 1 }));

  const first = createProcessSingleton(name, init);
  first.count = 42;
  const second = createProcessSingleton(name, init);

  expect(second).toBe(first);
  expect(second.count).toBe(42);
  expect(init).toHaveBeenCalledTimes(1);

  const distinct = createProcessSingleton(`${name}.other`, () => ({ count: 0 }));
  expect(distinct).not.toBe(first);
  expect(distinct.count).toBe(0);
});

it("shares runtime registered secrets through the process-wide logger singleton", () => {
  const token = `singleton-secret-${Date.now()}-xyz`;
  registerRuntimeSecret(token);

  const sharedSet = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("pingufunk.singleton.logger.registeredSecrets.v1")
  ] as Set<string> | undefined;
  expect(sharedSet?.has(token)).toBe(true);
  expect(redactText(`leak ${token} end`)).toBe("leak [REDACTED] end");
});

it("clears sonarr-rss LRU caches via registerCacheClearHook when clearMetadataCaches runs", async () => {
  await import("@/orchestration/sonarr-rss");

  const rssState = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("pingufunk.singleton.matching.sonarrRss.v1")
  ] as
    | {
        snapshots: { set(k: string, v: unknown): void; size: number };
        cursors: { set(k: string, v: number): void; size: number };
        snapshotBackfillCursors: { set(k: string, v: number): void; size: number };
        historicalCursors: { set(k: string, v: number): void; size: number };
        historicalOwners: { set(k: string, v: number): void; size: number };
      }
    | undefined;

  expect(rssState).toBeDefined();
  rssState!.snapshots.set("k1", { shows: [], expiresAt: Date.now() + 60_000 });
  rssState!.cursors.set("k1", 1);
  rssState!.snapshotBackfillCursors.set("k1", 2);
  rssState!.historicalCursors.set("k1", 3);
  rssState!.historicalOwners.set("k1", 4);
  expect(rssState!.snapshots.size).toBe(1);
  expect(rssState!.historicalCursors.size).toBe(1);

  clearMetadataCaches();

  expect(rssState!.snapshots.size).toBe(0);
  expect(rssState!.cursors.size).toBe(0);
  expect(rssState!.snapshotBackfillCursors.size).toBe(0);
  expect(rssState!.historicalCursors.size).toBe(0);
  expect(rssState!.historicalOwners.size).toBe(0);
});

it("shares catalogue sync listeners and state across the process-wide catalogue.sync singleton", async () => {
  const { onCatalogueSynced } = await import("@/catalogue/sync");
  const listener = vi.fn();
  const unsubscribe = onCatalogueSynced(listener);
  try {
    const syncState = (globalThis as Record<PropertyKey, unknown>)[
      Symbol.for("pingufunk.singleton.catalogue.sync.v1")
    ] as { syncedListeners: Set<unknown> } | undefined;
    expect(syncState).toBeDefined();
    expect(syncState!.syncedListeners.has(listener)).toBe(true);
  } finally {
    unsubscribe();
  }
});
