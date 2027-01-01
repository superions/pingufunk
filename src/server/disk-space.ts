import * as fs from "node:fs/promises";
import { SourceDownloadError } from "@/lib/download-failure";
import { notifyLowDiskSpace } from "@/lib/notifications";
import { createProcessSingleton } from "@/lib/process-singleton";

/** Minimum free disk headroom required before starting any transfer (512 MiB). */
const MIN_FREE_DISK_BYTES = 512 * 1024 * 1024;
/** Platform/virtual FS errors where `statfs` is genuinely unsupported (never mask I/O or missing mounts). */
const UNSUPPORTED_STATFS_CODES = new Set(["ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);

interface DiskSpaceStats {
  bavail: number | bigint;
  bsize: number | bigint;
}

type StatfsFn = (targetPath: string) => Promise<DiskSpaceStats>;

let activeStatfs: StatfsFn = (targetPath) => fs.statfs(targetPath);

function getReservations(): Map<string, number> {
  return createProcessSingleton("server.diskSpaceReservations", () => new Map<string, number>());
}

function getReservationLock(): { tail: Promise<void> } {
  return createProcessSingleton("server.diskSpaceLock", () => ({ tail: Promise.resolve() }));
}

async function withReservationLock<T>(work: () => Promise<T>): Promise<T> {
  const lock = getReservationLock();
  const previous = lock.tail;
  let release!: () => void;
  lock.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

/** Test hook for causal diskspace-guard verification without filling real disks. */
export function setStatfsImplementationForTests(fn: StatfsFn | null): void {
  activeStatfs = fn ?? ((targetPath) => fs.statfs(targetPath));
  if (fn === null) getReservations().clear();
}

function reservedPayloadBytes(expectedSizeBytes: number): number {
  const safeSize =
    Number.isFinite(expectedSizeBytes) && expectedSizeBytes > 0 ? expectedSizeBytes : 0;
  return safeSize > 0 ? Math.ceil(safeSize * 1.2) : 0;
}

function sumOtherReservations(excludeId?: string): number {
  let total = 0;
  for (const [id, bytes] of getReservations()) {
    if (id !== excludeId) total += bytes;
  }
  return total;
}

async function checkDirectories(directories: string[], required: number): Promise<void> {
  const uniqueDirs = [...new Set(directories.filter(Boolean))];
  for (const dir of uniqueDirs) {
    let stats: DiskSpaceStats;
    try {
      stats = await activeStatfs(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (UNSUPPORTED_STATFS_CODES.has(code)) {
        continue;
      }
      throw new SourceDownloadError("Unable to verify free disk space");
    }
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(freeBytes) || freeBytes < required) {
      if (Number.isFinite(freeBytes)) {
        void notifyLowDiskSpace({ freeBytes, requiredBytes: required });
      }
      throw new SourceDownloadError("Insufficient disk space");
    }
  }
}

/**
 * Reserve disk headroom for an active job across parallel transfers and fail closed when
 * free disk space on the temp or destination filesystem is below
 * `ceil(expectedSize * 1.2) + sum(otherReservations) + 512 MiB`.
 * Safe to invoke again once `Content-Length` or `resolveYoutubeMedia` refines expected size.
 */
export async function reserveDiskSpace(
  reservationId: string,
  directories: string[],
  expectedSizeBytes: number
): Promise<void> {
  return withReservationLock(async () => {
    const ownBytes = reservedPayloadBytes(expectedSizeBytes);
    const required = ownBytes + sumOtherReservations(reservationId) + MIN_FREE_DISK_BYTES;
    await checkDirectories(directories, required);
    getReservations().set(reservationId, ownBytes);
  });
}

/** Release a job's disk reservation when the transfer finishes, fails, or cancels. */
export function releaseDiskSpace(reservationId: string): void {
  getReservations().delete(reservationId);
}
