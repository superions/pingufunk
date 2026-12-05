import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDiskSpaceMetrics, resetDiskSpaceCache } from "./sab-status";

function makeStatFs(freeGb: number, totalGb: number) {
  const bsize = 4096;
  return {
    type: 0,
    bsize,
    blocks: Math.round((totalGb * 1024 ** 3) / bsize),
    bfree: Math.round((freeGb * 1024 ** 3) / bsize),
    bavail: Math.round((freeGb * 1024 ** 3) / bsize),
    files: 0,
    ffree: 0,
  };
}

describe("SAB diskspace metrics cache & timeout resilience", () => {
  beforeEach(() => {
    resetDiskSpaceCache();
  });

  it("caches statfs results within TTL and refreshes after expiry", async () => {
    let clock = 10_000;
    const statfs = vi
      .fn()
      .mockResolvedValueOnce(makeStatFs(480, 500))
      .mockResolvedValueOnce(makeStatFs(480, 500))
      .mockResolvedValueOnce(makeStatFs(450, 500))
      .mockResolvedValueOnce(makeStatFs(450, 500));

    const first = await getDiskSpaceMetrics({
      basePath: "/synthetic/complete",
      tempPath: "/synthetic/incomplete",
      statfs: statfs as never,
      ttlMs: 30_000,
      now: () => clock,
    });
    expect(first).toEqual({
      diskspace1: "480.00",
      diskspace2: "480.00",
      diskspacetotal1: "500.00",
      diskspacetotal2: "500.00",
    });
    expect(statfs).toHaveBeenCalledTimes(2);

    // Within TTL: served from cache with zero additional statfs syscalls.
    clock += 10_000;
    const cached = await getDiskSpaceMetrics({
      basePath: "/synthetic/complete",
      tempPath: "/synthetic/incomplete",
      statfs: statfs as never,
      ttlMs: 30_000,
      now: () => clock,
    });
    expect(cached).toEqual(first);
    expect(statfs).toHaveBeenCalledTimes(2);

    // After TTL expiry: refreshes cleanly.
    clock += 25_000;
    const refreshed = await getDiskSpaceMetrics({
      basePath: "/synthetic/complete",
      tempPath: "/synthetic/incomplete",
      statfs: statfs as never,
      ttlMs: 30_000,
      now: () => clock,
    });
    expect(refreshed.diskspace1).toBe("450.00");
    expect(statfs).toHaveBeenCalledTimes(4);
  });

  it("falls back to stale cached metrics (or 0.00 cold) without blocking when statfs hangs on busy CIFS", async () => {
    let clock = 1_000;
    const healthyStatfs = vi.fn().mockResolvedValue(makeStatFs(492, 500));
    const warm = await getDiskSpaceMetrics({
      basePath: "/synthetic/cifs/complete",
      tempPath: "/synthetic/cifs/incomplete",
      statfs: healthyStatfs as never,
      ttlMs: 1_000,
      now: () => clock,
    });
    expect(warm.diskspace1).toBe("492.00");

    // Expire TTL and simulate a stalled CIFS statfs syscall that never resolves.
    clock += 5_000;
    const hangingStatfs = vi.fn(() => new Promise<never>(() => {}));
    const started = Date.now();
    const staleFallback = await getDiskSpaceMetrics({
      basePath: "/synthetic/cifs/complete",
      tempPath: "/synthetic/cifs/incomplete",
      statfs: hangingStatfs as never,
      timeoutMs: 40,
      ttlMs: 1_000,
      now: () => clock,
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(staleFallback).toEqual(warm);

    // Cold cache with stalled statfs resolves promptly to safe zero fallback.
    resetDiskSpaceCache();
    const coldFallback = await getDiskSpaceMetrics({
      basePath: "/synthetic/cifs/complete",
      tempPath: "/synthetic/cifs/incomplete",
      statfs: hangingStatfs as never,
      timeoutMs: 40,
      ttlMs: 1_000,
      now: () => clock,
    });
    expect(coldFallback).toEqual({
      diskspace1: "0.00",
      diskspace2: "0.00",
      diskspacetotal1: "0.00",
      diskspacetotal2: "0.00",
    });
  });
});
