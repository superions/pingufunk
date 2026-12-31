import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  provider: "sqlite" as "sqlite" | "postgresql",
  autoCleanOrphans: null as string | null,
  pruneExpiredDatabaseCachesMock: vi.fn(),
  pruneActivityEventsMock: vi.fn(),
  queryRawUnsafeMock: vi.fn(),
  scanOrphanFilesMock: vi.fn(),
  deleteOrphanFilesMock: vi.fn(),
}));

vi.mock("@/lib/cache", () => ({
  pruneExpiredDatabaseCaches: state.pruneExpiredDatabaseCachesMock,
}));

vi.mock("./activity-store", () => ({
  pruneActivityEvents: state.pruneActivityEventsMock,
}));

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn(async (key: string) =>
    key === "download.autoCleanOrphans" ? state.autoCleanOrphans : null
  ),
}));

vi.mock("./orphan-scanner", () => ({
  scanOrphanFiles: state.scanOrphanFilesMock,
  deleteOrphanFiles: state.deleteOrphanFilesMock,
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
    state.autoCleanOrphans = null;
    state.pruneActivityEventsMock.mockResolvedValue(0);
    state.queryRawUnsafeMock.mockResolvedValue([]);
    state.scanOrphanFilesMock.mockResolvedValue({
      items: [],
      totalBytes: 0,
      truncated: false,
      scannedAt: new Date().toISOString(),
    });
    state.deleteOrphanFilesMock.mockResolvedValue({
      deleted: 0,
      skipped: 0,
      freedBytes: 0,
      errors: [],
    });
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

  it("runs automatic orphan cleanup during maintenance strictly when download.autoCleanOrphans is true (R4.1)", async () => {
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");

    // Disabled by default -> zero orphan scans/deletes
    state.autoCleanOrphans = "false";
    const disabledRun = await runDatabaseMaintenance();
    expect(disabledRun.orphansDeleted).toBeUndefined();
    expect(state.scanOrphanFilesMock).not.toHaveBeenCalled();

    // Enabled -> scans and deletes verified orphan entries
    state.autoCleanOrphans = "true";
    state.scanOrphanFilesMock.mockResolvedValueOnce({
      items: [
        {
          scope: "temp",
          relativePath: "stale/part.mp4",
          sizeBytes: 4096,
          modifiedAt: new Date().toISOString(),
          kind: "file",
        },
      ],
      totalBytes: 4096,
      truncated: false,
      scannedAt: new Date().toISOString(),
    });
    state.deleteOrphanFilesMock.mockResolvedValueOnce({
      deleted: 1,
      skipped: 0,
      freedBytes: 4096,
      errors: [],
    });

    const enabledRun = await runDatabaseMaintenance();
    expect(enabledRun.orphansDeleted).toBe(1);
    expect(enabledRun.orphansFreedBytes).toBe(4096);
    expect(state.deleteOrphanFilesMock).toHaveBeenCalledWith(
      [{ scope: "temp", relativePath: "stale/part.mp4" }],
      expect.objectContaining({ nowMs: expect.any(Number) })
    );
  });
});
