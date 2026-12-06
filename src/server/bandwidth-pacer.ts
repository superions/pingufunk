import {
  computeHlsPerSlotLimitKbps,
  resolveActiveSpeedLimitBytesPerSec,
  type BandwidthPolicy,
} from "@/lib/bandwidth-policy";
import { productSettingsContext } from "@/lib/product-settings-context";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";

const MAX_SLEEP_SLICE_MS = 250;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Load the active bandwidth policy directly from the cached settings store. */
async function loadBandwidthPolicy(): Promise<BandwidthPolicy> {
  return productSettingsContext.exit(async () => {
    const [globalRaw, schedEnabledRaw, startRaw, endRaw, schedLimitRaw] = await Promise.all([
      getSetting("download.speedLimitKbps"),
      getSetting("download.schedule.enabled"),
      getSetting("download.schedule.startTime"),
      getSetting("download.schedule.endTime"),
      getSetting("download.schedule.speedLimitKbps"),
    ]);
    return {
      globalLimitKbps: Number(configuredSetting("download.speedLimitKbps", globalRaw)),
      scheduleEnabled: configuredSetting("download.schedule.enabled", schedEnabledRaw) === "true",
      scheduleStartTime: configuredSetting("download.schedule.startTime", startRaw),
      scheduleEndTime: configuredSetting("download.schedule.endTime", endRaw),
      scheduleLimitKbps: Number(
        configuredSetting("download.schedule.speedLimitKbps", schedLimitRaw)
      ),
    };
  });
}

/** Resolve the currently active global bandwidth limit in Bytes/s (`0` = unlimited). */
export async function getActiveSpeedLimitBytesPerSec(now = new Date()): Promise<number> {
  try {
    const policy = await loadBandwidthPolicy();
    return resolveActiveSpeedLimitBytesPerSec(policy, now);
  } catch {
    return 0;
  }
}

/** Resolve the per-slot `--limit-rate` in KB/s for HLS `yt-dlp` downloads (`null` = unlimited). */
export async function getHlsSlotLimitKbps(now = new Date()): Promise<number | null> {
  const activeBytesPerSec = await getActiveSpeedLimitBytesPerSec(now);
  if (activeBytesPerSec <= 0) return null;
  let parallelHls = 1;
  try {
    parallelHls = await productSettingsContext.exit(async () =>
      Number(configuredSetting("download.parallel.hls", await getSetting("download.parallel.hls")))
    );
  } catch {
    parallelHls = 1;
  }
  return computeHlsPerSlotLimitKbps(activeBytesPerSec, parallelHls);
}

/**
 * Cooperative process-wide token bucket pacer shared across all concurrent MP4 & YouTube transfers.
 * One active transfer receives 100% of the configured budget; concurrent transfers share dynamically.
 * Supports live limit changes (picked up on the next slice) and immediate AbortSignal cancellation.
 */
export class TokenBucketPacer {
  private tokens = 0;
  private lastRefillMs: number | null = null;
  private readonly getRateBytesPerSec: () => Promise<number>;
  private readonly nowMs: () => number;

  constructor(getRateBytesPerSec: () => Promise<number>, nowMs: () => number = () => Date.now()) {
    this.getRateBytesPerSec = getRateBytesPerSec;
    this.nowMs = nowMs;
  }

  async consume(bytes: number, signal?: AbortSignal): Promise<void> {
    if (bytes <= 0) return;
    signal?.throwIfAborted();

    const rate = await this.getRateBytesPerSec();
    if (!Number.isFinite(rate) || rate <= 0) {
      this.tokens = 0;
      this.lastRefillMs = null;
      return;
    }

    const now = this.nowMs();
    if (this.lastRefillMs === null) {
      this.lastRefillMs = now;
      // Start with a small burst window (100ms, min 8 KiB) so the first chunk writes promptly
      // while sustained transfers adhere tightly to the target rate.
      this.tokens = Math.min(bytes, Math.max(rate * 0.1, 8 * 1024));
    } else {
      const elapsedSec = Math.max(0, (now - this.lastRefillMs) / 1000);
      this.lastRefillMs = now;
      const maxBurst = Math.max(rate * 0.25, 16 * 1024);
      this.tokens = Math.min(maxBurst, this.tokens + elapsedSec * rate);
    }

    this.tokens -= bytes;
    if (this.tokens >= 0) return;

    let activeRate = rate;
    let remainingWaitMs = Math.ceil((-this.tokens / activeRate) * 1000);
    while (remainingWaitMs > 0) {
      signal?.throwIfAborted();
      const slice = Math.min(remainingWaitMs, MAX_SLEEP_SLICE_MS);
      await sleepAbortable(slice, signal);
      remainingWaitMs -= slice;
      if (remainingWaitMs > 0) {
        // Re-check live settings so disabling or raising the limit takes effect within 250ms.
        const latestRate = await this.getRateBytesPerSec();
        if (!Number.isFinite(latestRate) || latestRate <= 0) {
          this.tokens = 0;
          this.lastRefillMs = null;
          return;
        }
        if (latestRate > activeRate) {
          remainingWaitMs = Math.ceil((remainingWaitMs * activeRate) / latestRate);
          activeRate = latestRate;
        }
      }
    }
  }
}

const globalBandwidthPacer = new TokenBucketPacer(() => getActiveSpeedLimitBytesPerSec());

export function paceDownloadBytes(bytes: number, signal: AbortSignal): Promise<void> {
  return globalBandwidthPacer.consume(bytes, signal);
}
