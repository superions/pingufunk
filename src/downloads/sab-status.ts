import * as fs from "node:fs/promises";
import path from "node:path";
import { getDownloadBasePath, InvalidDownloadInputError } from "@/lib/download-paths";

export const ACTIVE_QUEUE_STATUSES = ["queued", "downloading", "converting", "paused"] as const;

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

async function statPathGb(targetPath: string): Promise<{ freeGb: string; totalGb: string }> {
  const candidates = [targetPath, path.dirname(targetPath)];
  for (const candidate of candidates) {
    try {
      const stats = await fs.statfs(candidate);
      const blockSize = Number(stats.bsize);
      const freeBytes = Number(stats.bavail) * blockSize;
      const totalBytes = Number(stats.blocks) * blockSize;
      if (Number.isFinite(freeBytes) && Number.isFinite(totalBytes) && totalBytes >= 0) {
        return {
          freeGb: (Math.max(0, freeBytes) / 1024 ** 3).toFixed(2),
          totalGb: (Math.max(0, totalBytes) / 1024 ** 3).toFixed(2),
        };
      }
    } catch {
      // Try parent directory or fall through to safe zero fallback.
    }
  }
  return { freeGb: "0.00", totalGb: "0.00" };
}

export async function getDiskSpaceMetrics(): Promise<DiskSpaceMetrics> {
  const basePath = await getDownloadBasePath();
  const tempPath = process.env.DOWNLOAD_TEMP_PATH || path.join(basePath, "incomplete");
  const [completeStats, tempStats] = await Promise.all([
    statPathGb(basePath),
    statPathGb(tempPath),
  ]);
  return {
    diskspace1: completeStats.freeGb,
    diskspace2: tempStats.freeGb,
    diskspacetotal1: completeStats.totalGb,
    diskspacetotal2: tempStats.totalGb,
  };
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
