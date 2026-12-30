import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  provider: "sqlite" as "sqlite" | "postgresql",
  pruneExpiredDatabaseCachesMock: vi.fn(),
  queryRawUnsafeMock: vi.fn(),
}));

vi.mock("@/lib/cache", () => ({
  pruneExpiredDatabaseCaches: state.pruneExpiredDatabaseCachesMock,
}));

vi.mock("@/lib/db", () => ({
  get databaseProvider() {
    return state.provider;
  },
  prisma: {
    $queryRawUnsafe: state.queryRawUnsafeMock,
  },
}));

import {
  runDatabaseMaintenance,
  startDbMaintenanceScheduler,
  stopDbMaintenanceScheduler,
} from "./db-maintenance";

describe("independent DB maintenance scheduler (R2.1b)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    state.provider = "sqlite";
    state.queryRawUnsafeMock.mockResolvedValue([]);
    state.pruneExpiredDatabaseCachesMock.mockResolvedValue({
      skipped: false,
      sourceEnrichments: 2,
      tvdbEpisodes: 4,
      tvdbSeries: 1,
      tmdbMovies: 1,
      enqueueIntents: 3,
      topicCategories: 2,
    });
  });

  afterEach(async () => {
    await stopDbMaintenanceScheduler();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("strictly skips writes and timers when PINGUFUNK_WRITES_ENABLED=0", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");

    const result = await runDatabaseMaintenance();
    expect(result).toEqual({
      skipped: true,
      pruned: {
        skipped: true,
        sourceEnrichments: 0,
        tvdbEpisodes: 0,
        tvdbSeries: 0,
        tmdbMovies: 0,
        enqueueIntents: 0,
        topicCategories: 0,
      },
      sqliteOptimized: false,
      sqliteWalCheckpointed: false,
    });
    expect(state.pruneExpiredDatabaseCachesMock).not.toHaveBeenCalled();
    expect(state.queryRawUnsafeMock).not.toHaveBeenCalled();

    startDbMaintenanceScheduler();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("prunes expired caches including TopicCategory and runs SQLite PRAGMA optimize + PASSIVE WAL checkpoint", async () => {
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    state.provider = "sqlite";

    const result = await runDatabaseMaintenance();
    expect(result.skipped).toBe(false);
    expect(result.pruned.topicCategories).toBe(2);
    expect(result.sqliteOptimized).toBe(true);
    expect(result.sqliteWalCheckpointed).toBe(true);
    expect(state.pruneExpiredDatabaseCachesMock).toHaveBeenCalledTimes(1);
    expect(state.queryRawUnsafeMock).toHaveBeenCalledWith("PRAGMA optimize");
    expect(state.queryRawUnsafeMock).toHaveBeenCalledWith("PRAGMA wal_checkpoint(PASSIVE)");
  });

  it("skips SQLite PRAGMAs on PostgreSQL while still pruning expired database caches", async () => {
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    state.provider = "postgresql";

    const result = await runDatabaseMaintenance();
    expect(result.skipped).toBe(false);
    expect(result.sqliteOptimized).toBe(false);
    expect(result.sqliteWalCheckpointed).toBe(false);
    expect(state.pruneExpiredDatabaseCachesMock).toHaveBeenCalledTimes(1);
    expect(state.queryRawUnsafeMock).not.toHaveBeenCalled();
  });

  it("runs periodically every 6 hours independently of Filmliste sync and stops cleanly", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");

    startDbMaintenanceScheduler();
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(state.pruneExpiredDatabaseCachesMock).toHaveBeenCalledTimes(1);

    await stopDbMaintenanceScheduler();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(state.pruneExpiredDatabaseCachesMock).toHaveBeenCalledTimes(1);
  });
});
