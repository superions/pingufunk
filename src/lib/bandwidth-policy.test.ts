import { afterEach, describe, expect, it, vi } from "vitest";

const { getSettingMock } = vi.hoisted(() => ({
  getSettingMock: vi.fn<(_key: string) => Promise<string | null>>(async () => null),
}));

vi.mock("./settings", () => ({
  getSetting: getSettingMock,
}));

import {
  getActiveTransferSlotCounts,
  getEffectiveTokenBucketBytesPerSec,
  getHlsSlotLimitKbps,
  registerActiveTransferSlot,
  TokenBucketPacer,
} from "./bandwidth-pacer";
import {
  computeHlsPerSlotLimitKbps,
  isWithinScheduleWindow,
  parseSabSpeedLimitInput,
  parseTimeHhmmMinutes,
  resolveActiveSpeedLimitBytesPerSec,
  resolveActiveSpeedLimitKbps,
  type BandwidthPolicy,
} from "./bandwidth-policy";
import { normalizeSetting } from "./settings-schema";

function localTime(hours: number, minutes: number): Date {
  return new Date(2026, 5, 15, hours, minutes, 0, 0);
}

describe("bandwidth-policy (F4.1)", () => {
  it("parses strict HH:MM times and normalizes time-hhmm settings", () => {
    expect(parseTimeHhmmMinutes("00:00")).toBe(0);
    expect(parseTimeHhmmMinutes("07:30")).toBe(450);
    expect(parseTimeHhmmMinutes("23:59")).toBe(1439);
    expect(parseTimeHhmmMinutes("24:00")).toBeNull();
    expect(parseTimeHhmmMinutes("7:00")).toBeNull();
    expect(parseTimeHhmmMinutes("12:60")).toBeNull();

    expect(normalizeSetting("download.schedule.startTime", "07:00")).toBe("07:00");
    expect(normalizeSetting("download.schedule.endTime", "23:59")).toBe("23:59");
    expect(normalizeSetting("download.schedule.startTime", "24:00")).toBeNull();
    expect(normalizeSetting("download.schedule.startTime", "7:00")).toBeNull();
    expect(normalizeSetting("download.speedLimitKbps", "2048")).toBe("2048");
    expect(normalizeSetting("download.speedLimitKbps", "1000001")).toBeNull();
  });

  it("evaluates daytime (07:00-23:00) and overnight (23:00-07:00) schedule windows accurately", () => {
    // Daytime window
    expect(isWithinScheduleWindow("07:00", "23:00", localTime(6, 59))).toBe(false);
    expect(isWithinScheduleWindow("07:00", "23:00", localTime(7, 0))).toBe(true);
    expect(isWithinScheduleWindow("07:00", "23:00", localTime(15, 30))).toBe(true);
    expect(isWithinScheduleWindow("07:00", "23:00", localTime(22, 59))).toBe(true);
    expect(isWithinScheduleWindow("07:00", "23:00", localTime(23, 0))).toBe(false);

    // Overnight window
    expect(isWithinScheduleWindow("23:00", "07:00", localTime(22, 59))).toBe(false);
    expect(isWithinScheduleWindow("23:00", "07:00", localTime(23, 0))).toBe(true);
    expect(isWithinScheduleWindow("23:00", "07:00", localTime(0, 0))).toBe(true);
    expect(isWithinScheduleWindow("23:00", "07:00", localTime(3, 15))).toBe(true);
    expect(isWithinScheduleWindow("23:00", "07:00", localTime(6, 59))).toBe(true);
    expect(isWithinScheduleWindow("23:00", "07:00", localTime(7, 0))).toBe(false);

    // Empty window (start === end)
    expect(isWithinScheduleWindow("07:00", "07:00", localTime(7, 0))).toBe(false);
  });

  it("resolves active global vs scheduled limits in KB/s and Bytes/s", () => {
    const policy: BandwidthPolicy = {
      globalLimitKbps: 10_240,
      scheduleEnabled: true,
      scheduleStartTime: "07:00",
      scheduleEndTime: "23:00",
      scheduleLimitKbps: 1_500,
    };
    expect(resolveActiveSpeedLimitKbps(policy, localTime(12, 0))).toBe(1_500);
    expect(resolveActiveSpeedLimitBytesPerSec(policy, localTime(12, 0))).toBe(1_500 * 1024);
    expect(resolveActiveSpeedLimitKbps(policy, localTime(23, 30))).toBe(10_240);
    expect(resolveActiveSpeedLimitBytesPerSec(policy, localTime(23, 30))).toBe(10_240 * 1024);

    // Scheduled unlimited (0) during night window overrides global cap
    const nightUnlimited: BandwidthPolicy = {
      globalLimitKbps: 2_000,
      scheduleEnabled: true,
      scheduleStartTime: "23:00",
      scheduleEndTime: "07:00",
      scheduleLimitKbps: 0,
    };
    expect(resolveActiveSpeedLimitBytesPerSec(nightUnlimited, localTime(2, 0))).toBe(0);
    expect(resolveActiveSpeedLimitBytesPerSec(nightUnlimited, localTime(14, 0))).toBe(2_000 * 1024);
  });

  it("computes per-slot HLS --limit-rate with a 64K floor", () => {
    expect(computeHlsPerSlotLimitKbps(0, 2)).toBeNull();
    expect(computeHlsPerSlotLimitKbps(2048 * 1024, 1)).toBe(2048);
    expect(computeHlsPerSlotLimitKbps(2048 * 1024, 4)).toBe(512);
    expect(computeHlsPerSlotLimitKbps(100 * 1024, 4)).toBe(64);
  });

  it("parses SABnzbd speedlimit grammar incl. percentages and rejects invalid inputs (R3.4)", () => {
    expect(parseSabSpeedLimitInput("0")).toBe(0);
    expect(parseSabSpeedLimitInput("100%")).toBe(0);
    expect(parseSabSpeedLimitInput("50%")).toBe(5120);
    expect(parseSabSpeedLimitInput("50%", 2000)).toBe(1000);
    expect(parseSabSpeedLimitInput("1%", 1000)).toBe(64); // respects 64 KB/s floor
    expect(parseSabSpeedLimitInput("512")).toBe(512);
    expect(parseSabSpeedLimitInput("2048K")).toBe(2048);
    expect(parseSabSpeedLimitInput("2048kb")).toBe(2048);
    expect(parseSabSpeedLimitInput("5M")).toBe(5120);
    expect(parseSabSpeedLimitInput("2MB")).toBe(2048);

    for (const bad of [
      "",
      "  ",
      "-5",
      "0%",
      "101%",
      "-50%",
      "50.5%",
      "1.5M",
      "1000001",
      "1000M",
      "fast",
      null,
    ]) {
      expect(parseSabSpeedLimitInput(bad)).toBeNull();
    }
  });

  it("shortens an active TokenBucketPacer wait within one 250ms slice when the rate limit is raised live", async () => {
    vi.useFakeTimers();
    try {
      let currentRateBytesPerSec = 10_000; // 10 KB/s
      const pacer = new TokenBucketPacer(async () => currentRateBytesPerSec);

      // 100 KB at 10 KB/s starts with ~9s debt (> 35 slices)
      let done = false;
      const pending = pacer.consume(100_000).then(() => {
        done = true;
      });

      // Raise limit to 10 MB/s right after the first 250ms slice
      await vi.advanceTimersByTimeAsync(100);
      expect(done).toBe(false);
      currentRateBytesPerSec = 10_000_000;
      await vi.advanceTimersByTimeAsync(200);
      await pending;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("extends an active TokenBucketPacer wait when the rate limit is lowered live (schedule transition) (R4.3)", async () => {
    vi.useFakeTimers();
    try {
      let currentRateBytesPerSec = 200_000; // 200 KB/s -> 100 KB waits ~400ms
      const pacer = new TokenBucketPacer(async () => currentRateBytesPerSec);

      let done = false;
      const pending = pacer.consume(100_000).then(() => {
        done = true;
      });

      // Lower limit 10x to 20 KB/s during the first 250ms slice (e.g. daytime schedule starts)
      await vi.advanceTimersByTimeAsync(100);
      currentRateBytesPerSec = 20_000;
      // After 600ms total it must NOT have finished yet (original 400ms debt was scaled up)
      await vi.advanceTimersByTimeAsync(500);
      expect(done).toBe(false);

      // Removing limit completes promptly on the next slice
      currentRateBytesPerSec = 0;
      await vi.advanceTimersByTimeAsync(250);
      await pending;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("process-wide active slot coordination across MP4 + HLS lanes (R4.3)", () => {
    afterEach(() => {
      getSettingMock.mockReset();
      getSettingMock.mockResolvedValue(null);
    });

    it("allocates 100% of global limit to a single active HLS slot even when parallel.hls=4 and splits MP4+HLS to <=1x cap", async () => {
      getSettingMock.mockImplementation(async (key: string) => {
        if (key === "download.speedLimitKbps") return "2000";
        if (key === "download.parallel.hls") return "4";
        return null;
      });

      // 1. Single active HLS transfer gets full 2000 KB/s (not 2000/4 = 500 KB/s).
      const hlsSlot = registerActiveTransferSlot("hls");
      try {
        expect(getActiveTransferSlotCounts()).toMatchObject({ hls: 1, mp4: 0, total: 1 });
        expect(await getHlsSlotLimitKbps(new Date(), hlsSlot)).toBe(2000);

        // 2. When an MP4 transfer joins concurrently, HLS recalculates to 1000 KB/s and
        // TokenBucket receives the remaining 1000 KB/s so MP4 + HLS <= 2000 KB/s (1x global cap).
        const mp4Slot = registerActiveTransferSlot("mp4");
        try {
          const hlsRateKbps = await getHlsSlotLimitKbps(new Date(), hlsSlot);
          const tokenBucketRateBytes = await getEffectiveTokenBucketBytesPerSec(new Date());
          expect(hlsRateKbps).toBe(1000);
          expect(tokenBucketRateBytes).toBe(1000 * 1024);
          expect(hlsRateKbps! * 1024 + tokenBucketRateBytes).toBeLessThanOrEqual(2000 * 1024);
        } finally {
          mp4Slot.release();
        }
      } finally {
        hlsSlot.release();
      }
      expect(getActiveTransferSlotCounts().total).toBe(0);
    });
  });
});
