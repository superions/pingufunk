const MAX_SPEED_LIMIT_KBPS = 1_000_000;
export const MIN_HLS_LIMIT_RATE_KBPS = 64;

export interface BandwidthPolicy {
  globalLimitKbps: number;
  scheduleEnabled: boolean;
  scheduleStartTime: string;
  scheduleEndTime: string;
  scheduleLimitKbps: number;
}

const TIME_HHMM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Parse strict 24-hour `HH:MM` into minutes since midnight (`0..1439`). */
export function parseTimeHhmmMinutes(hhmm: string): number | null {
  const match = TIME_HHMM_PATTERN.exec(hhmm.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Evaluate whether `now` (in local container timezone `TZ`) falls inside `[startTime, endTime)`.
 * Supports both daytime windows (e.g. `07:00–23:00`) and overnight windows (e.g. `23:00–07:00`).
 */
export function isWithinScheduleWindow(
  startTime: string,
  endTime: string,
  now: Date = new Date()
): boolean {
  const start = parseTimeHhmmMinutes(startTime);
  const end = parseTimeHhmmMinutes(endTime);
  if (start === null || end === null || start === end) return false;
  const current = now.getHours() * 60 + now.getMinutes();
  if (start < end) {
    return current >= start && current < end;
  }
  // Overnight window wraps past midnight (e.g. 23:00 -> 07:00).
  return current >= start || current < end;
}

function clampKbps(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(MAX_SPEED_LIMIT_KBPS, Math.trunc(raw));
}

/** Resolve the currently active global bandwidth cap in KB/s (`0` = unlimited). */
export function resolveActiveSpeedLimitKbps(
  policy: BandwidthPolicy,
  now: Date = new Date()
): number {
  if (
    policy.scheduleEnabled &&
    isWithinScheduleWindow(policy.scheduleStartTime, policy.scheduleEndTime, now)
  ) {
    return clampKbps(policy.scheduleLimitKbps);
  }
  return clampKbps(policy.globalLimitKbps);
}

/** Resolve the currently active global bandwidth cap in Bytes/s (`0` = unlimited). */
export function resolveActiveSpeedLimitBytesPerSec(
  policy: BandwidthPolicy,
  now: Date = new Date()
): number {
  return resolveActiveSpeedLimitKbps(policy, now) * 1024;
}

/**
 * Compute per-slot `yt-dlp --limit-rate` value in KB/s for HLS transfers.
 * Returns `null` when unlimited; enforces a floor of `64K` when limited so streams do not stall.
 */
export function computeHlsPerSlotLimitKbps(
  activeBytesPerSec: number,
  parallelHlsSlots: number
): number | null {
  if (!Number.isFinite(activeBytesPerSec) || activeBytesPerSec <= 0) return null;
  const slots = Math.max(1, Math.trunc(parallelHlsSlots) || 1);
  const perSlotKbps = Math.floor(activeBytesPerSec / 1024 / slots);
  return Math.max(MIN_HLS_LIMIT_RATE_KBPS, perSlotKbps);
}

const DEFAULT_SAB_PERCENT_BASE_KBPS = 10_240;

/**
 * Parse SABnzbd `set_speedlimit` / `speedlimit` values into KB/s (`0` = unlimited):
 * - `"0"` or `"100%"` -> `0` (unlimited)
 * - `"1%"`..`"99%"` -> scaled against `referenceMaxKbps` (default 10 MB/s baseline, floor 64 KB/s)
 * - `<N>`, `<N>K`, `<N>KB` -> `N` KB/s
 * - `<N>M`, `<N>MB` -> `N * 1024` KB/s
 * Rejects negatives, decimals, overflow (`> 1_000_000 KB/s`), `"0%"`, and percentages `> 100%`.
 */
export function parseSabSpeedLimitInput(
  raw: string | null | undefined,
  referenceMaxKbps?: number
): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "0" || trimmed === "100%") return 0;

  const percentMatch = /^(\d+)%$/.exec(trimmed);
  if (percentMatch) {
    const percent = Number(percentMatch[1]);
    if (!Number.isSafeInteger(percent) || percent < 1 || percent > 99) return null;
    const baseKbps =
      typeof referenceMaxKbps === "number" &&
      Number.isFinite(referenceMaxKbps) &&
      referenceMaxKbps > 0
        ? Math.min(MAX_SPEED_LIMIT_KBPS, Math.trunc(referenceMaxKbps))
        : DEFAULT_SAB_PERCENT_BASE_KBPS;
    return Math.min(
      MAX_SPEED_LIMIT_KBPS,
      Math.max(MIN_HLS_LIMIT_RATE_KBPS, Math.round((percent / 100) * baseKbps))
    );
  }

  const kbMatch = /^(\d+)\s*(?:k|kb)?$/i.exec(trimmed);
  if (kbMatch) {
    const kbps = Number(kbMatch[1]);
    return Number.isSafeInteger(kbps) && kbps >= 0 && kbps <= MAX_SPEED_LIMIT_KBPS ? kbps : null;
  }

  const mbMatch = /^(\d+)\s*(?:m|mb)$/i.exec(trimmed);
  if (mbMatch) {
    const mb = Number(mbMatch[1]);
    const kbps = mb * 1024;
    return Number.isSafeInteger(kbps) && kbps >= 0 && kbps <= MAX_SPEED_LIMIT_KBPS ? kbps : null;
  }

  return null;
}
