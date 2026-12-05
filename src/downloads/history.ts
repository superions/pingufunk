import * as fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { assertWritesEnabled } from "@/lib/write-gate";
import { emitQueueUpdated } from "@/lib/live-events";
import {
  assertLocalFileSafeForRemoval,
  getDownloadBasePath,
  localFilePathForRemoval,
  publicDownloadCategory,
  UnsafeDownloadPathError,
  validateCategory,
  validateReleaseTitle,
} from "@/lib/download-paths";
import { readPersistedJobSpec } from "@/lib/job-spec";
import { triggerDownloadProcessing } from "./queue-mutations";

export /** Non-recursively remove a job's own empty directory strictly beneath its category root. */
async function removeEmptyJobDirectory(filePath: string, localBasePath: string): Promise<void> {
  const jobDir = path.dirname(filePath);
  const resolvedBase = path.resolve(localBasePath);
  const resolvedJobDir = path.resolve(jobDir);
  const relative = path.relative(resolvedBase, resolvedJobDir);
  // Require at least `<category>/<jobDir>` depth so category/root folders are never targeted.
  const segments = relative.split(path.sep).filter(Boolean);
  if (relative.startsWith("..") || path.isAbsolute(relative) || segments.length < 2) return;
  await fs.rmdir(resolvedJobDir).catch((error: NodeJS.ErrnoException) => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(error.code ?? "")) {
      throw error;
    }
  });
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
  if (delFiles && download.filePath) {
    const localBasePath = await getDownloadBasePath();
    const localPath = localFilePathForRemoval(
      { ...download, filePath: download.filePath },
      localBasePath,
      process.env.DOWNLOAD_FOLDER_PATH_MAPPING
    );
    const mappedPath = process.env.DOWNLOAD_FOLDER_PATH_MAPPING
      ? path.join(
          process.env.DOWNLOAD_FOLDER_PATH_MAPPING,
          path.relative(path.resolve(localBasePath), localPath)
        )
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
    if (await assertLocalFileSafeForRemoval(localPath, localBasePath)) {
      try {
        await fs.unlink(localPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await removeEmptyJobDirectory(localPath, localBasePath).catch(() => {});
    }
  }

  await prisma.download.delete({
    where: { id: nzoId },
  });
  emitQueueUpdated("history.deleted");

  return true;
}

export async function deleteHistoryItems(
  idsOrAll: string[] | "all",
  delFiles: boolean
): Promise<number> {
  assertWritesEnabled();
  if (idsOrAll === "all") {
    const rows = await prisma.download.findMany({
      where: { status: { in: ["completed", "failed"] } },
      select: { id: true },
    });
    let deleted = 0;
    for (const row of rows) {
      if (await deleteHistoryItem(row.id, delFiles)) deleted++;
    }
    return deleted;
  }
  let deleted = 0;
  for (const id of idsOrAll) {
    if (await deleteHistoryItem(id, delFiles)) deleted++;
  }
  return deleted;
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
  readPersistedJobSpec(download.mediaExpectations, download.url);

  // A failed insertion must not discard the old history entry; a new ID owns
  // the retry so its temp and completed paths cannot collide with the old job.
  const newId = randomUUID();
  await prisma.$transaction(async (tx) => {
    await tx.download.create({
      data: {
        id: newId,
        title: download.title,
        url: download.url,
        category: publicCategory,
        status: "queued",
        progress: 0,
        priority: download.priority,
        mediaExpectations: download.mediaExpectations ?? null,
      },
    });
    await tx.download.delete({ where: { id: nzoId } });
  });
  triggerDownloadProcessing();
  emitQueueUpdated("retried");
  return { id: newId };
}
