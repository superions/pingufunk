import * as fs from "node:fs/promises";
import { SourceDownloadError } from "@/lib/download-failure";

/** Minimum free disk headroom required before starting any transfer (512 MiB). */
export const MIN_FREE_DISK_BYTES = 512 * 1024 * 1024;

export interface DiskSpaceStats {
  bavail: number | bigint;
  bsize: number | bigint;
}

type StatfsFn = (targetPath: string) => Promise<DiskSpaceStats>;

let activeStatfs: StatfsFn = (targetPath) => fs.statfs(targetPath);

/** Test hook for causal diskspace-guard verification without filling real disks. */
export function setStatfsImplementationForTests(fn: StatfsFn | null): void {
  activeStatfs = fn ?? ((targetPath) => fs.statfs(targetPath));
}

export function requiredDiskBytes(expectedSizeBytes: number): number {
  const safeSize =
    Number.isFinite(expectedSizeBytes) && expectedSizeBytes > 0 ? expectedSizeBytes : 0;
  return safeSize > 0 ? Math.ceil(safeSize * 1.2) + MIN_FREE_DISK_BYTES : MIN_FREE_DISK_BYTES;
}

/**
 * Fail closed before starting an HTTP/HLS/YouTube transfer when free disk space on the
 * temp or destination filesystem is below `ceil(expectedSize * 1.2) + 512 MiB`.
 */
export async function assertSufficientDiskSpace(
  directories: string[],
  expectedSizeBytes: number
): Promise<void> {
  const required = requiredDiskBytes(expectedSizeBytes);
  const uniqueDirs = [...new Set(directories.filter(Boolean))];
  for (const dir of uniqueDirs) {
    let stats: DiskSpaceStats;
    try {
      stats = await activeStatfs(dir);
    } catch {
      // Skip only when the platform/virtual FS does not expose statfs metadata.
      continue;
    }
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(freeBytes) && freeBytes < required) {
      throw new SourceDownloadError("Insufficient disk space");
    }
  }
}
