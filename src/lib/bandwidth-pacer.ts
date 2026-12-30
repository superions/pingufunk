import { sleepAbortable } from "@/lib/abort-sleep";
import {
  computeHlsPerSlotLimitKbps,
  MIN_HLS_LIMIT_RATE_KBPS,
  resolveActiveSpeedLimitBytesPerSec,
  type BandwidthPolicy,
} from "@/lib/bandwidth-policy";
import { createProcessSingleton } from "@/lib/process-singleton";
import { productSettingsContext } from "@/lib/product-settings-context";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import type { JobTransport } from "@/types/provider";

const MAX_SLEEP_SLICE_MS = 250;
const MIN_PACED_BYTES_PER_SEC = MIN_HLS_LIMIT_RATE_KBPS * 1024;

interface ActiveTransferSlotRecord {
  lane: JobTransport;
  /** Bytes/s reserved by an external `yt-dlp --limit-rate` HLS process. */
  reservedBytesPerSec: number;
}

export interface ActiveTransferSlotHandle {
  setReservedBytesPerSec(bytesPerSec: number): void;
  release(): void;
}

export interface ActiveTransferSlotCounts {
  mp4: number;
  hls: number;
  youtube: number;
  total: number;
  reservedHlsBytesPerSec: number;
}

function getActiveSlotRegistry(): Map<symbol, ActiveTransferSlotRecord> {
  return createProcessSingleton<Map<symbol, ActiveTransferSlotRecord>>(
    "bandwidthPacer.activeTransferSlots",
    () => new Map()
  );
}

/**
 * Register one active transfer slot in the process-wide bandwidth coordinator.
 * Keeps `transports` completely decoupled from `server` while ensuring MP4, HLS,
 * and YouTube share the single configured global/scheduled bandwidth budget.
 */
export function registerActiveTransferSlot(lane: JobTransport): ActiveTransferSlotHandle {
  const registry = getActiveSlotRegistry();
  const id = Symbol(lane);
  const record: ActiveTransferSlotRecord = { lane, reservedBytesPerSec: 0 };
  registry.set(id, record);
  let released = false;
  return {
    setReservedBytesPerSec(bytesPerSec: number) {
      if (released) return;
      record.reservedBytesPerSec =
        Number.isFinite(bytesPerSec) && bytesPerSec > 0 ? Math.trunc(bytesPerSec) : 0;
    },
    release() {
      if (released) return;
      released = true;
      registry.delete(id);
    },
  };
}

/** Snapshot currently active transfer slots and HLS reserved bandwidth across all lanes. */
export function getActiveTransferSlotCounts(): ActiveTransferSlotCounts {
  const registry = getActiveSlotRegistry();
  let mp4 = 0;
  let hls = 0;
  let youtube = 0;
  let reservedHlsBytesPerSec = 0;
  for (const entry of registry.values()) {
    if (entry.lane === "mp4") mp4++;
    else if (entry.lane === "hls") {
      hls++;
      reservedHlsBytesPerSec += entry.reservedBytesPerSec;
    } else if (entry.lane === "youtube") {
      youtube++;
    }
  }
  return { mp4, hls, youtube, total: mp4 + hls + youtube, reservedHlsBytesPerSec };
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

/**
 * Resolve the effective token-bucket bandwidth budget for Node-paced transfers (MP4 + YouTube)
 * after accounting for concurrently active HLS `yt-dlp --limit-rate` reservations so MP4 + HLS
 * together stay within the configured global cap instead of summing to ~2x.
 */
export async function getEffectiveTokenBucketBytesPerSec(now = new Date()): Promise<number> {
  const activeBytesPerSec = await getActiveSpeedLimitBytesPerSec(now);
  if (activeBytesPerSec <= 0) return 0;
  const counts = getActiveTransferSlotCounts();
  if (counts.hls <= 0 || counts.reservedHlsBytesPerSec <= 0) {
    return activeBytesPerSec;
  }
  const remaining = activeBytesPerSec - counts.reservedHlsBytesPerSec;
  if (remaining >= MIN_PACED_BYTES_PER_SEC) {
    return remaining;
  }
  // If an HLS slot started alone before MP4 joined, divide fairly by active slots with a floor.
  const fairShare = Math.floor(activeBytesPerSec / Math.max(1, counts.total));
  return Math.max(MIN_PACED_BYTES_PER_SEC, Math.min(activeBytesPerSec, fairShare));
}

/**
 * Resolve the per-slot `--limit-rate` in KB/s for HLS `yt-dlp` downloads (`null` = unlimited).
 * Divides the active global cap across **actually active** transfer slots (never idle configured
 * slots) and updates the caller's slot reservation so concurrent MP4/YouTube lanes yield bandwidth.
 */
export async function getHlsSlotLimitKbps(
  now = new Date(),
  slotHandle?: ActiveTransferSlotHandle
): Promise<number | null> {
  const activeBytesPerSec = await getActiveSpeedLimitBytesPerSec(now);
  if (activeBytesPerSec <= 0) {
    slotHandle?.setReservedBytesPerSec(0);
    return null;
  }
  const counts = getActiveTransferSlotCounts();
  // When `slotHandle` is supplied, the caller is already registered in `counts.total`.
  const activeSlots = slotHandle ? Math.max(1, counts.total) : Math.max(1, counts.total + 1);
  const perSlotKbps = computeHlsPerSlotLimitKbps(activeBytesPerSec, activeSlots);
  slotHandle?.setReservedBytesPerSec(perSlotKbps ? perSlotKbps * 1024 : 0);
  return perSlotKbps;
}

/**
 * Cooperative process-wide token bucket pacer shared across all concurrent MP4 & YouTube transfers.
 * One active transfer receives 100% of the remaining budget; concurrent transfers share dynamically.
 * Supports live limit increases, decreases, and schedule transitions within 250ms, plus immediate AbortSignal cancellation.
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
        // Re-check live settings/slots so limit raises, reductions, and schedule switches take effect within 250ms.
        const latestRate = await this.getRateBytesPerSec();
        if (!Number.isFinite(latestRate) || latestRate <= 0) {
          this.tokens = 0;
          this.lastRefillMs = null;
          return;
        }
        if (latestRate !== activeRate) {
          remainingWaitMs = Math.ceil((remainingWaitMs * activeRate) / latestRate);
          activeRate = latestRate;
        }
      }
    }
  }
}

const globalBandwidthPacer = new TokenBucketPacer(() => getEffectiveTokenBucketBytesPerSec());

export function paceDownloadBytes(bytes: number, signal: AbortSignal): Promise<void> {
  return globalBandwidthPacer.consume(bytes, signal);
}
