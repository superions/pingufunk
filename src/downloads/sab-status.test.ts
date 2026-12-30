import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearActivities, recordActivity } from "@/lib/activity-log";
import {
  clearSabWarnings,
  getDiskSpaceMetrics,
  getSabWarnings,
  resetDiskSpaceCache,
} from "./sab-status";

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

  it("caches statfs results within TTL, maps diskspace1=temp and diskspace2=complete per SAB spec, and refreshes after expiry (R3.4)", async () => {
    let clock = 10_000;
    const statfs = vi.fn(async (target: string) => {
      if (target.includes("incomplete")) {
        return clock < 30_000 ? makeStatFs(120, 200) : makeStatFs(95, 200);
      }
      return clock < 30_000 ? makeStatFs(480, 500) : makeStatFs(450, 500);
    });

    const first = await getDiskSpaceMetrics({
      basePath: "/synthetic/complete",
      tempPath: "/synthetic/incomplete",
      statfs: statfs as never,
      ttlMs: 30_000,
      now: () => clock,
    });
    // Per SABnzbd spec: diskspace1 = temp/incomplete, diskspace2 = complete.
    expect(first).toEqual({
      diskspace1: "120.00",
      diskspace2: "480.00",
      diskspacetotal1: "200.00",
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
    expect(refreshed).toEqual({
      diskspace1: "95.00",
      diskspace2: "450.00",
      diskspacetotal1: "200.00",
      diskspacetotal2: "500.00",
    });
    expect(statfs).toHaveBeenCalledTimes(4);
  });

  it("exposes operational warnings while excluding client sab.* input rejections and clears via clearSabWarnings() (R3.4)", () => {
    clearActivities();
    clearSabWarnings();
    expect(getSabWarnings()).toEqual([]);

    // Client SAB 400 validation errors must not pollute server warnings
    recordActivity({
      category: "download",
      type: "sab.addfile",
      target: "sonarr",
      outcome: "error",
      errorCode: "ENQUEUE_REQUEST_ERROR",
    });
    expect(getSabWarnings()).toEqual([]);

    // Operational download failures and partial source outages surface as SAB warnings
    recordActivity({
      category: "download",
      type: "download.failed",
      target: "job-1",
      outcome: "error",
      errorCode: "ENOSPC",
    });
    recordActivity({
      category: "search",
      type: "source.partial",
      target: "srf",
      outcome: "partial",
      errorCode: "partial_srf",
    });

    const warnings = getSabWarnings();
    expect(warnings).toHaveLength(2);
    expect(warnings.some((w) => w.type === "ERROR" && w.text.includes("ENOSPC"))).toBe(true);
    expect(warnings.some((w) => w.type === "WARNING" && w.text.includes("partial_srf"))).toBe(true);

    clearSabWarnings();
    expect(getSabWarnings()).toEqual([]);
    clearActivities();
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
