import * as fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { prisma, writeTransaction } from "@/lib/db";
import { getDownloadPathMapping, getDownloadTempPath } from "@/lib/env";
import { assertWritesEnabled } from "@/lib/write-gate";
import { emitQueueUpdated } from "@/lib/live-events";
import {
  assertLocalFileSafeForRemoval,
  getDownloadBasePath,
  InvalidDownloadInputError,
  jobDirectoryName,
  localFilePathForRemoval,
  publicDownloadCategory,
  removeEmptyJobDirectory,
  UnsafeDownloadPathError,
  validateCategory,
  validateReleaseTitle,
} from "@/lib/download-paths";
import { JobSpecError, readPersistedJobSpec, serializeJobSpec } from "@/lib/job-spec";
import { describeError, logger } from "@/lib/logger";
import { triggerDownloadProcessing } from "./queue-mutations";

type HistoryDeleteSelector = string[] | "all" | "completed" | "failed";

interface BulkDeleteHistoryResult {
  deleted: number;
  skipped: number;
}

interface BulkRetryResult {
  retried: number;
  skipped: number;
  nzo_ids: string[];
}

async function removeJobSidecarSubtitles(
  videoLocalPath: string,
  localBasePath: string,
  ownerJobId: string
): Promise<void> {
  const ext = path.extname(videoLocalPath).toLowerCase();
  if (ext !== ".mp4" && ext !== ".mkv") return;

  const jobDir = path.dirname(videoLocalPath);
  const resolvedBase = path.resolve(localBasePath);
  const resolvedJobDir = path.resolve(jobDir);
  const relative = path.relative(resolvedBase, resolvedJobDir);
  // Require at least `<category>/<jobDir>` depth (analogous to removeEmptyJobDirectory)
  // so flat legacy category folders are never scanned for sidecars.
  const segments = relative.split(path.sep).filter(Boolean);
  if (relative.startsWith("..") || path.isAbsolute(relative) || segments.length < 2) return;

  let dirStat;
  try {
    dirStat = await fs.lstat(resolvedJobDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return;

  let entries: string[];
  try {
    entries = await fs.readdir(resolvedJobDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  const baseName = path.basename(videoLocalPath, path.extname(videoLocalPath));
  const prefix = `${baseName}.`;
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    if (!entry.toLowerCase().endsWith(".srt")) continue;
    // Match `<base>.<tag>.srt` (require non-empty tag between `<base>.` and `.srt`).
    if (entry.length <= prefix.length + 4) continue;

    const candidatePath = path.join(resolvedJobDir, entry);
    let stat;
    try {
      stat = await fs.lstat(candidatePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;

    let safe = false;
    try {
      safe = await assertLocalFileSafeForRemoval(candidatePath, localBasePath);
    } catch (error) {
      if (error instanceof UnsafeDownloadPathError) continue;
      throw error;
    }
    if (!safe) continue;

    const pathMapping = getDownloadPathMapping();
    const mappedCandidate = pathMapping
      ? path.join(pathMapping, path.relative(resolvedBase, candidatePath))
      : candidatePath;
    const otherOwner = await prisma.download.findFirst({
      where: {
        id: { not: ownerJobId },
        filePath: { in: [...new Set([candidatePath, mappedCandidate])] },
      },
      select: { id: true },
    });
    if (otherOwner) continue;

    try {
      await fs.unlink(candidatePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function removeStagingDirTree(dirPath: string, depth: number): Promise<void> {
  if (depth < 0) return;
  let stat;
  try {
    stat = await fs.lstat(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await removeStagingDirTree(entryPath, depth - 1);
    } else if (entry.isFile()) {
      await fs.unlink(entryPath).catch(() => {});
    }
  }
  await fs.rmdir(dirPath).catch(() => {});
}

async function cleanupHistoryTempDirectory(
  title: string,
  id: string,
  localBasePath: string
): Promise<void> {
  try {
    const tempPath = getDownloadTempPath(localBasePath);
    const jobDir = jobDirectoryName(title, id);
    const tempJobDir = path.join(tempPath, jobDir);
    await removeStagingDirTree(tempJobDir, 4);
  } catch {
    /* Best-effort cleanup for staging leftovers; never abort history deletion. */
  }
}

export async function deleteHistoryItem(nzoId: string, delFiles: boolean): Promise<boolean> {
  assertWritesEnabled();
  const download = await prisma.download.findUnique({
    where: { id: nzoId },
  });

  if (!download || !["completed", "failed"].includes(download.status)) {
    return false;
  }

  // Map old remote paths only within the configured root. Unsafe paths leave
  // both the file and history entry intact instead of deleting a neighbor.
  if (delFiles) {
    const localBasePath = await getDownloadBasePath();
    if (download.filePath) {
      const pathMapping = getDownloadPathMapping();
      const localPath = localFilePathForRemoval(
        { ...download, filePath: download.filePath },
        localBasePath,
        pathMapping
      );
      const mappedPath = pathMapping
        ? path.join(pathMapping, path.relative(path.resolve(localBasePath), localPath))
        : localPath;
      const otherOwner = await prisma.download.findFirst({
        where: {
          id: { not: nzoId },
          filePath: { in: [...new Set([localPath, mappedPath, download.filePath])] },
        },
        select: { id: true },
      });
      if (otherOwner) {
        throw new UnsafeDownloadPathError("Download file is also referenced by another job");
      }
      // Symlinks or root escapes throw UnsafeDownloadPathError inside assertLocalFileSafeForRemoval.
      // A false return means the primary video is already gone (e.g. imported by Sonarr/Radarr), so
      // any remaining job-owned sidecar .srt files and the empty job folder still get cleaned up.
      if (await assertLocalFileSafeForRemoval(localPath, localBasePath)) {
        try {
          await fs.unlink(localPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      await removeJobSidecarSubtitles(localPath, localBasePath, nzoId);
      await removeEmptyJobDirectory(localPath, localBasePath).catch(() => {});
    }
    // Also clean staging leftovers in tempJobDir (e.g. failed job partials) when delFiles=true.
    await cleanupHistoryTempDirectory(download.title, download.id, localBasePath);
  }

  await prisma.download.delete({
    where: { id: nzoId },
  });
  emitQueueUpdated("history.deleted");

  return true;
}

export async function deleteHistoryItemsDetailed(
  idsOrFilter: HistoryDeleteSelector,
  delFiles: boolean
): Promise<BulkDeleteHistoryResult> {
  assertWritesEnabled();
  if (typeof idsOrFilter === "string") {
    const statusFilter = idsOrFilter === "all" ? { in: ["completed", "failed"] } : idsOrFilter;
    const rows = await prisma.download.findMany({
      where: { status: statusFilter },
      orderBy: [{ completedAt: "asc" }, { createdAt: "asc" }],
      select: { id: true },
    });
    let deleted = 0;
    let skipped = 0;
    for (const row of rows) {
      try {
        if (await deleteHistoryItem(row.id, delFiles)) deleted++;
      } catch (error) {
        if (error instanceof UnsafeDownloadPathError) {
          // Preserve shared/unsafe files and their history row during bulk cleanup instead of aborting mid-batch.
          skipped++;
          continue;
        }
        throw error;
      }
    }
    return { deleted, skipped };
  }
  let deleted = 0;
  for (const id of idsOrFilter) {
    if (await deleteHistoryItem(id, delFiles)) deleted++;
  }
  return { deleted, skipped: 0 };
}

export async function deleteHistoryItems(
  idsOrFilter: HistoryDeleteSelector,
  delFiles: boolean
): Promise<number> {
  const result = await deleteHistoryItemsDetailed(idsOrFilter, delFiles);
  return result.deleted;
}

export async function retryDownload(nzoId: string): Promise<{ id: string } | null> {
  assertWritesEnabled();
  const download = await prisma.download.findUnique({
    where: { id: nzoId },
  });

  if (!download || !["completed", "failed"].includes(download.status)) {
    return null;
  }
  const publicCategory = publicDownloadCategory(download.category);
  validateCategory(publicCategory);
  validateReleaseTitle(download.title);

  // Do not let a retry downgrade corrupt v1 data or inherit a prior probe result.
  // Manual retries also reset any automatic restart recovery attempt counter.
  const parsedSpec = readPersistedJobSpec(download.mediaExpectations, download.url);
  let nextExpectations = download.mediaExpectations ?? null;
  if (parsedSpec && parsedSpec.restartAttempts !== undefined) {
    const { restartAttempts: _reset, ...cleanSpec } = parsedSpec;
    nextExpectations = serializeJobSpec(cleanSpec);
  }

  // A failed insertion must not discard the old history entry; a new ID owns
  // the retry so its temp and completed paths cannot collide with the old job.
  const newId = randomUUID();
  await writeTransaction(async (tx) => {
    await tx.download.create({
      data: {
        id: newId,
        title: download.title,
        url: download.url,
        category: publicCategory,
        status: "queued",
        progress: 0,
        priority: download.priority,
        mediaExpectations: nextExpectations,
      },
    });
    await tx.download.delete({ where: { id: nzoId } });
  });
  triggerDownloadProcessing();
  emitQueueUpdated("retried");
  return { id: newId };
}

export async function retryFailedDownloads(limit = 50): Promise<BulkRetryResult> {
  assertWritesEnabled();
  const boundedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
  const rows = await prisma.download.findMany({
    where: { status: "failed" },
    orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
    take: boundedLimit,
    select: { id: true },
  });

  const nzoIds: string[] = [];
  let skipped = 0;
  for (const row of rows) {
    try {
      const retried = await retryDownload(row.id);
      if (retried) {
        nzoIds.push(retried.id);
      } else {
        skipped++;
      }
    } catch (error) {
      if (error instanceof InvalidDownloadInputError || error instanceof JobSpecError) {
        // Isolate corrupt legacy rows so valid failed jobs can still be retried.
        logger.warn("Downloads", "Skipped corrupt failed history entry during bulk retry", {
          id: row.id,
          ...describeError(error),
        });
        skipped++;
        continue;
      }
      throw error;
    }
  }

  return { retried: nzoIds.length, skipped, nzo_ids: nzoIds };
}
