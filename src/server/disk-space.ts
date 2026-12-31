import * as fs from "node:fs/promises";
import path from "node:path";
import { createProcessSingleton } from "@/lib/process-singleton";
import { SourceDownloadError } from "@/lib/download-failure";

/** Minimum free disk headroom required before starting any transfer (512 MiB). */
const MIN_FREE_DISK_BYTES = 512 * 1024 * 1024;
const DEFAULT_DISK_MULTIPLIER = 1.2;

interface DiskSpaceStats {
  bavail: number | bigint;
  bsize: number | bigint;
  blocks?: number | bigint;
}

type StatfsFn = (targetPath: string) => Promise<DiskSpaceStats>;

export interface DiskSpaceCheckOptions {
  /** Required multiple of `expectedSizeBytes` (default 1.2 for transfer, 2.0 for remux/cross-FS copy). */
  multiplier?: number;
  /** Baseline free headroom beyond reserved job bytes (default 512 MiB). */
  minFreeBytes?: number;
  /** Existing reservation ID whose own reserved bytes must not be double-counted. */
  excludeReservationId?: string;
}

interface DiskReservation {
  dirs: Set<string>;
  bytes: number;
}

const activeReservations = createProcessSingleton(
  "server.diskSpaceReservations",
  () => new Map<string, DiskReservation>()
);

let activeStatfs: StatfsFn = (targetPath) => fs.statfs(targetPath);

/** Test hook for causal diskspace-guard verification without filling real disks. */
export function setStatfsImplementationForTests(fn: StatfsFn | null): void {
  activeStatfs = fn ?? ((targetPath) => fs.statfs(targetPath));
}

/** Test hook to clear active process-wide disk reservations between isolated cases. */
export function resetDiskSpaceReservationsForTests(): void {
  activeReservations.clear();
}

function normalizeDirs(directories: readonly string[]): string[] {
  return [...new Set(directories.filter(Boolean).map((dir) => path.resolve(dir)))];
}

function otherReservedBytesForDir(dir: string, excludeReservationId?: string): number {
  let sum = 0;
  for (const [id, reservation] of activeReservations) {
    if (excludeReservationId && id === excludeReservationId) continue;
    if (reservation.dirs.has(dir)) {
      sum += reservation.bytes;
    }
  }
  return sum;
}

async function checkDirectories(
  directories: readonly string[],
  expectedSizeBytes: number,
  options?: DiskSpaceCheckOptions
): Promise<{ dirs: string[]; reservedBytes: number }> {
  const safeSize =
    Number.isFinite(expectedSizeBytes) && expectedSizeBytes > 0 ? expectedSizeBytes : 0;
  const multiplier =
    options?.multiplier !== undefined &&
    Number.isFinite(options.multiplier) &&
    options.multiplier > 0
      ? options.multiplier
      : DEFAULT_DISK_MULTIPLIER;
  const minFreeBytes =
    options?.minFreeBytes !== undefined &&
    Number.isFinite(options.minFreeBytes) &&
    options.minFreeBytes >= 0
      ? options.minFreeBytes
      : MIN_FREE_DISK_BYTES;

  const jobBytes = safeSize > 0 ? Math.ceil(safeSize * multiplier) : 0;
  const required = jobBytes + minFreeBytes;
  const uniqueDirs = normalizeDirs(directories);

  for (const dir of uniqueDirs) {
    let stats: DiskSpaceStats;
    try {
      stats = await activeStatfs(dir);
    } catch {
      // Fail closed: an unreadable or stalled filesystem stat must never authorize multi-GB writes.
      throw new SourceDownloadError("Disk space check unavailable");
    }
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(freeBytes) || freeBytes < 0) {
      throw new SourceDownloadError("Disk space check unavailable");
    }
    const otherReserved = otherReservedBytesForDir(dir, options?.excludeReservationId);
    const effectiveFree = freeBytes - otherReserved;
    if (effectiveFree < required) {
      throw new SourceDownloadError("Insufficient disk space");
    }
  }

  return { dirs: uniqueDirs, reservedBytes: jobBytes };
}

/**
 * Verify free disk space on target filesystems accounting for concurrent active reservations.
 * Fails closed on `statfs` errors or insufficient headroom.
 */
export async function assertSufficientDiskSpace(
  directories: string[],
  expectedSizeBytes: number,
  options?: DiskSpaceCheckOptions
): Promise<void> {
  await checkDirectories(directories, expectedSizeBytes, options);
}

/**
 * Best-effort free/total disk space probe used by periodic low-disk-space alerting.
 * Returns `null` if `statfs` fails or the target path does not exist.
 */
export async function probeFreeDiskSpace(
  directory: string
): Promise<{ freeBytes: number; totalBytes: number } | null> {
  try {
    const stats = await activeStatfs(path.resolve(directory));
    const bsize = Number(stats.bsize);
    const freeBytes = Number(stats.bavail) * bsize;
    const totalBytes = stats.blocks !== undefined ? Number(stats.blocks) * bsize : freeBytes;
    if (!Number.isFinite(freeBytes) || freeBytes < 0) return null;
    return {
      freeBytes,
      totalBytes: Number.isFinite(totalBytes) && totalBytes >= freeBytes ? totalBytes : freeBytes,
    };
  } catch {
    return null;
  }
}

/**
 * Reserve disk bytes process-wide for `reservationId` across parallel downloads.
 * Subsequent calls for the same job (e.g. once HTTP `Content-Length` arrives or before 2× remux)
 * atomically upgrade the reservation without double-counting the job's own prior estimate.
 */
export async function reserveDiskSpace(
  reservationId: string,
  directories: string[],
  expectedSizeBytes: number,
  options?: Omit<DiskSpaceCheckOptions, "excludeReservationId">
): Promise<void> {
  const { dirs, reservedBytes } = await checkDirectories(directories, expectedSizeBytes, {
    ...options,
    excludeReservationId: reservationId,
  });
  const existing = activeReservations.get(reservationId);
  const mergedDirs = new Set([...(existing?.dirs ?? []), ...dirs]);
  const nextBytes = Math.max(existing?.bytes ?? 0, reservedBytes);
  activeReservations.set(reservationId, { dirs: mergedDirs, bytes: nextBytes });
}

/** Release a job's process-wide disk-space reservation (must be called in a `finally` block). */
export function releaseDiskSpaceReservation(reservationId: string): void {
  activeReservations.delete(reservationId);
}
