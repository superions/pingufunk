import { describe, expect, it, vi } from "vitest";
import { TokenBucketPacer } from "./bandwidth-pacer";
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
});
