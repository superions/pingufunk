import * as fs from "node:fs/promises";
import path from "node:path";
import { listActivities } from "@/lib/activity-log";
import { createProcessSingleton } from "@/lib/process-singleton";
import { getDownloadBasePath, InvalidDownloadInputError } from "@/lib/download-paths";
import { getDownloadTempPath } from "@/lib/env";

export const ACTIVE_QUEUE_STATUSES = ["queued", "downloading", "converting", "paused"] as const;

export interface SabWarning {
  text: string;
  type: "WARNING" | "ERROR";
  origin: string;
  time: number;
}

const MAX_SAB_WARNINGS = 50;
const sabWarningState = createProcessSingleton("downloads.sabWarnings", () => ({
  clearedAtMs: 0,
}));

/**
 * Operational warnings exposed to SABnzbd `mode=warnings` and `fullstatus.have_warnings`.
 * Filters out client HTTP 400 SAB input rejections (`sab.*`) so malformed uploads never
 * pollute server health warnings.
 */
export function getSabWarnings(): SabWarning[] {
  const activities = listActivities({ limit: 100 });
  const warnings: SabWarning[] = [];
  for (const entry of activities) {
    if (entry.outcome !== "error" && entry.outcome !== "partial") continue;
    if (entry.type.startsWith("sab.")) continue;
    const timestampMs = Date.parse(entry.timestamp);
    if (!Number.isFinite(timestampMs) || timestampMs <= sabWarningState.clearedAtMs) continue;
    const summaryParts = [entry.type, entry.target, entry.errorCode, entry.detail].filter(Boolean);
    warnings.push({
      text: summaryParts.join(" · "),
      type: entry.outcome === "error" ? "ERROR" : "WARNING",
      origin: entry.category,
      time: Math.floor(timestampMs / 1000),
    });
    if (warnings.length >= MAX_SAB_WARNINGS) break;
  }
  return warnings;
}

/** Advance the SABnzbd warnings watermark (`mode=warnings&name=clear`). */
export function clearSabWarnings(): void {
  sabWarningState.clearedAtMs = Date.now();
}

/**
 * Normalize SABnzbd's priority scale into Pingufunk's persisted integer priority + pause state:
 * - `-100` (Default, sent by Sonarr/Radarr) -> Normal (`0`)
 * - `-2` (Paused) -> paused status + Normal (`0`)
 * - `-1` (Low), `0` (Normal), `1` (High), `2` (Force) -> exact integer priority
 */
export function normalizeSabPriority(raw: string | number | null | undefined): {
  priority: number;
  pause: boolean;
} {
  if (raw === null || raw === undefined || raw === "") {
    return { priority: 0, pause: false };
  }
  const text = typeof raw === "number" ? String(raw) : raw.trim();
  if (!/^-?\d+$/.test(text)) {
    throw new InvalidDownloadInputError("Invalid download priority");
  }
  const value = Number(text);
  if (value === -100 || value === 0) return { priority: 0, pause: false };
  if (value === -2) return { priority: 0, pause: true };
  if (value === -1 || value === 1 || value === 2) return { priority: value, pause: false };
  throw new InvalidDownloadInputError("Invalid download priority");
}

export function formatSabPriorityLabel(priority: number, status: string): string {
  if (status === "paused") return "Paused";
  if (priority >= 2) return "Force";
  if (priority === 1) return "High";
  if (priority <= -1) return "Low";
  return "Normal";
}

export function formatSabSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0 B/s";
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${Math.round(bytesPerSec)} B/s`;
}

/**
 * Format seconds remaining as SABnzbd's strict "H:MM:SS" timeleft format.
 * Radarr/Sonarr's SABnzbd client parser rejects anything else (including
 * "M:SS" for under an hour, or a free-text placeholder) with
 * "Expected either 0:0:0:0 or 0:0:0 format, but received: ..." - which
 * makes every queue poll fail, so they never see an in-progress download
 * even while it's genuinely downloading. Always emit the full form.
 */
export function formatSabnzbdTimeleft(secondsLeft: number): string {
  const safeSeconds = Number.isFinite(secondsLeft) && secondsLeft > 0 ? Math.round(secondsLeft) : 0;
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;
  return `${hours}:${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

export interface DiskSpaceMetrics {
  diskspace1: string;
  diskspace2: string;
  diskspacetotal1: string;
  diskspacetotal2: string;
}

const DISK_SPACE_CACHE_TTL_MS = 30_000;
const STATFS_TIMEOUT_MS = 1_500;
const ZERO_PATH_STATS = { freeGb: "0.00", totalGb: "0.00" } as const;

type StatfsFn = typeof fs.statfs;

interface DiskSpaceCacheEntry {
  metrics: DiskSpaceMetrics;
  updatedAt: number;
}

const diskSpaceCache = new Map<string, DiskSpaceCacheEntry>();
const diskSpaceInFlight = new Map<string, Promise<DiskSpaceMetrics>>();

export function resetDiskSpaceCache(): void {
  diskSpaceCache.clear();
  diskSpaceInFlight.clear();
}

async function boundedStatfs(
  candidate: string,
  statfsFn: StatfsFn,
  timeoutMs: number
): Promise<Awaited<ReturnType<StatfsFn>> | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const statPromise = statfsFn(candidate).catch(() => null);
    return await Promise.race([
      statPromise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function statPathGb(
  targetPath: string,
  statfsFn: StatfsFn,
  timeoutMs: number
): Promise<{ freeGb: string; totalGb: string } | null> {
  const candidates = [targetPath, path.dirname(targetPath)];
  for (const candidate of candidates) {
    const stats = await boundedStatfs(candidate, statfsFn, timeoutMs);
    if (!stats) continue;
    const blockSize = Number(stats.bsize);
    const freeBytes = Number(stats.bavail) * blockSize;
    const totalBytes = Number(stats.blocks) * blockSize;
    if (Number.isFinite(freeBytes) && Number.isFinite(totalBytes) && totalBytes >= 0) {
      return {
        freeGb: (Math.max(0, freeBytes) / 1024 ** 3).toFixed(2),
        totalGb: (Math.max(0, totalBytes) / 1024 ** 3).toFixed(2),
      };
    }
  }
  return null;
}

export interface DiskSpaceOptions {
  basePath?: string;
  tempPath?: string;
  statfs?: StatfsFn;
  timeoutMs?: number;
  ttlMs?: number;
  now?: () => number;
}

/**
 * Read disk space for SABnzbd status/queue headers with short TTL caching,
 * in-flight deduplication, and bounded statfs timeouts so a busy CIFS/NFS
 * share during remuxing or Sonarr imports never fails mode=queue with 500.
 */
export async function getDiskSpaceMetrics(options?: DiskSpaceOptions): Promise<DiskSpaceMetrics> {
  const basePath = options?.basePath ?? (await getDownloadBasePath());
  const tempPath = options?.tempPath ?? getDownloadTempPath(basePath);
  const statfsFn = options?.statfs ?? fs.statfs;
  const timeoutMs = options?.timeoutMs ?? STATFS_TIMEOUT_MS;
  const ttlMs = options?.ttlMs ?? DISK_SPACE_CACHE_TTL_MS;
  const now = options?.now ?? Date.now;
  const cacheKey = `${basePath}\0${tempPath}`;

  const cached = diskSpaceCache.get(cacheKey);
  if (cached && now() - cached.updatedAt < ttlMs) {
    return cached.metrics;
  }

  const existingRefresh = diskSpaceInFlight.get(cacheKey);
  if (existingRefresh) {
    return existingRefresh;
  }

  const refresh = (async (): Promise<DiskSpaceMetrics> => {
    const [completeStats, tempStats] = await Promise.all([
      statPathGb(basePath, statfsFn, timeoutMs),
      statPathGb(tempPath, statfsFn, timeoutMs),
    ]);

    if (!completeStats && !tempStats && cached) {
      // Stale-while-error: preserve last known metrics during transient CIFS stalls.
      return cached.metrics;
    }

    // Per SABnzbd spec: diskspace1/diskspacetotal1 = temporary/incomplete folder,
    // diskspace2/diskspacetotal2 = completed download folder.
    const metrics: DiskSpaceMetrics = {
      diskspace1: tempStats?.freeGb ?? cached?.metrics.diskspace1 ?? ZERO_PATH_STATS.freeGb,
      diskspace2: completeStats?.freeGb ?? cached?.metrics.diskspace2 ?? ZERO_PATH_STATS.freeGb,
      diskspacetotal1:
        tempStats?.totalGb ?? cached?.metrics.diskspacetotal1 ?? ZERO_PATH_STATS.totalGb,
      diskspacetotal2:
        completeStats?.totalGb ?? cached?.metrics.diskspacetotal2 ?? ZERO_PATH_STATS.totalGb,
    };
    if (completeStats || tempStats) {
      diskSpaceCache.set(cacheKey, { metrics, updatedAt: now() });
    }
    return metrics;
  })().finally(() => {
    diskSpaceInFlight.delete(cacheKey);
  });

  diskSpaceInFlight.set(cacheKey, refresh);
  return refresh;
}

export interface QueueItem {
  nzo_id: string;
  filename: string;
  status: string;
  percentage: string;
  timeleft: string;
  cat: string;
  mb: string;
  mbleft: string;
  speed: string;
  priority: string;
}

export interface HistoryItem {
  nzo_id: string;
  name: string;
  status: string;
  completed: number;
  category: string;
  storage: string;
  bytes: number;
  fail_message: string;
}

export interface SabnzbdQueue {
  slots: QueueItem[];
  noofslots: number;
  noofslots_total: number;
  start: number;
  limit: number;
  status: "Downloading" | "Paused" | "Idle";
  paused: boolean;
  speed: string;
  kbpersec: string;
  speedlimit: string;
  speedlimit_abs: string;
  mb: string;
  mbleft: string;
  diskspace1: string;
  diskspace2: string;
  diskspacetotal1: string;
  diskspacetotal2: string;
}

export interface SabnzbdHistory {
  slots: HistoryItem[];
  noofslots: number;
  noofslots_total: number;
  start: number;
  limit: number;
}

export interface SabnzbdFullStatus {
  status: {
    paused: boolean;
    speed: string;
    kbpersec: string;
    speedlimit: string;
    speedlimit_abs: string;
    mbleft: string;
    mb: string;
    noofslots: number;
    state: "Downloading" | "Paused" | "Idle";
    have_warnings: string;
    diskspace1: string;
    diskspace2: string;
    diskspacetotal1: string;
    diskspacetotal2: string;
  };
}
