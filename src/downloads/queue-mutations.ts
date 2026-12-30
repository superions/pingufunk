import * as fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { prisma, databaseProvider, writeTransaction } from "@/lib/db";
import { getDownloadPathMapping, getDownloadTempPath } from "@/lib/env";
import { applySourceAdmission } from "@/lib/source-admission";
import { serialSqliteEnqueue } from "@/lib/serial-enqueue";
import { parseSabSpeedLimitInput } from "@/lib/bandwidth-policy";
import { clearSettingsCache, getSetting } from "@/lib/settings";
import { assertWritesEnabled, writesEnabled } from "@/lib/write-gate";
import { emitQueueUpdated } from "@/lib/live-events";
import { describeError, logger } from "@/lib/logger";
import {
  cancelActiveDownload,
  clearCancelledDownload,
  clearPausedDownload,
  clearQueueAutoResume,
  isQueuePaused,
  isQueuePausedHydrated,
  pauseActiveDownload,
  QUEUE_PAUSED_CONFIG_KEY,
  scheduleQueueAutoResume,
  setQueuePaused,
} from "@/server/download-worker-state";
import {
  assertLocalFileSafeForRemoval,
  categoryDirectory,
  getDownloadBasePath,
  jobDirectoryName,
  localFilePathForRemoval,
  publicDownloadCategory,
  removeEmptyJobDirectory,
  UnsafeDownloadPathError,
  validateCategory,
  validateReleaseTitle,
} from "@/lib/download-paths";
import { isPairedProgrammeJobSpec, serializeJobSpec, type JobSpec } from "@/lib/job-spec";
import { createEnqueueIntent } from "./enqueue-intent";
import { releaseSourceAdmission } from "./source-enqueue";
import { ACTIVE_QUEUE_STATUSES, normalizeSabPriority } from "./sab-status";

const SAB_DUPLICATE_COMPLETED_WINDOW_MS = 10 * 60_000;

async function findSabDuplicateDownload(
  client: Pick<typeof prisma, "download">,
  url: string,
  title: string,
  category: string,
  mediaExpectations: string | null
): Promise<{ id: string } | null> {
  const recentCutoff = new Date(Date.now() - SAB_DUPLICATE_COMPLETED_WINDOW_MS);
  return client.download.findFirst({
    where: {
      url,
      title,
      category,
      mediaExpectations,
      OR: [
        { status: { in: [...ACTIVE_QUEUE_STATUSES] } },
        { status: "completed", completedAt: { gte: recentCutoff } },
      ],
    },
    orderBy: [{ createdAt: "desc" }],
    select: { id: true },
  });
}

export async function addToQueue(
  url: string,
  title: string,
  category: string,
  mediaExpectations?: JobSpec,
  enqueueKey?: string,
  options?: { priority?: number; paused?: boolean; sizeBytes?: number; deduplicateSab?: boolean }
): Promise<{ id: string }> {
  assertWritesEnabled();
  validateCategory(category);
  validateReleaseTitle(title);
  const priority = options?.priority ?? 0;
  const initialStatus: "queued" | "paused" = options?.paused ? "paused" : "queued";
  const totalSize =
    typeof options?.sizeBytes === "number" &&
    Number.isSafeInteger(options.sizeBytes) &&
    options.sizeBytes > 0
      ? BigInt(options.sizeBytes)
      : BigInt(0);
  const admit = releaseSourceAdmission(url, mediaExpectations);
  const data = {
    id: randomUUID(),
    title,
    url,
    category,
    status: initialStatus,
    progress: 0,
    priority,
    totalSize,
    mediaExpectations: mediaExpectations === undefined ? null : serializeJobSpec(mediaExpectations),
  };
  const download =
    enqueueKey !== undefined
      ? await createEnqueueIntent(data, enqueueKey, admit)
      : await (async () => {
          if (!admit) {
            if (options?.deduplicateSab) {
              const existing = await findSabDuplicateDownload(
                prisma,
                url,
                title,
                category,
                data.mediaExpectations
              );
              if (existing) return { id: existing.id, created: false };
            }
            if (databaseProvider === "sqlite") return prisma.download.create({ data });
            // A statement result after reconnect is not a durable admission
            // receipt. Like typed/keyed jobs, legacy PG jobs acknowledge COMMIT
            // before returning their UUID or waking either source worker.
            return writeTransaction((tx) => tx.download.create({ data }));
          }
          const admission = await admit();
          const paired = isPairedProgrammeJobSpec(mediaExpectations);
          const persist = () =>
            writeTransaction(async (tx) => {
              if ((paired || options?.deduplicateSab) && databaseProvider === "postgresql") {
                // Native Sonarr searches both member episodes independently and SAB retries
                // may re-post the exact same release; lock the intent atomically.
                const lock = createHash("sha256")
                  .update(
                    JSON.stringify([data.url, data.title, data.category, data.mediaExpectations])
                  )
                  .digest()
                  .readBigInt64BE();
                await tx.$queryRaw`SELECT pg_advisory_xact_lock(${lock})::text`;
              }
              await applySourceAdmission(tx, admission);
              if (options?.deduplicateSab) {
                const existing = await findSabDuplicateDownload(
                  tx,
                  url,
                  title,
                  category,
                  data.mediaExpectations
                );
                if (existing) return { id: existing.id, created: false };
              }
              if (paired) {
                const existing = await tx.download.findFirst({
                  where: {
                    url: data.url,
                    title: data.title,
                    category: data.category,
                    mediaExpectations: data.mediaExpectations,
                    status: { in: [...ACTIVE_QUEUE_STATUSES] },
                  },
                  select: { id: true },
                });
                if (existing) return { id: existing.id, created: false };
              }
              const created = await tx.download.create({ data });
              return { ...created, created: true };
            });
          return databaseProvider === "sqlite" ? serialSqliteEnqueue(persist) : persist();
        })();

  // Trigger download processing asynchronously only when enqueued in active queued state
  if (initialStatus === "queued" && (!("created" in download) || download.created)) {
    triggerDownloadProcessing();
  }
  emitQueueUpdated("enqueued");

  return { id: download.id };
}

// Trigger download processing without blocking
export function triggerDownloadProcessing(): void {
  // Use dynamic import to load the download manager only on server-side
  import("@/server/download-manager")
    .then(({ startDownloadProcessing }) => {
      startDownloadProcessing().catch((error) =>
        logger.error("Download", "Failed to start download processing", describeError(error))
      );
    })
    .catch((error) => {
      logger.error("Download", "Failed to load download manager", describeError(error));
    });
}

async function cleanupJobStagingDirectory(
  title: string,
  id: string,
  category: string
): Promise<void> {
  try {
    const basePath = await getDownloadBasePath();
    const tempPath = getDownloadTempPath(basePath);
    const jobDir = jobDirectoryName(title, id);
    const tempJobDir = path.join(tempPath, jobDir);
    const completeJobDir = path.join(
      categoryDirectory(basePath, publicDownloadCategory(category)),
      jobDir
    );

    const entries = await fs.readdir(tempJobDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) {
        await fs.unlink(path.join(tempJobDir, entry.name)).catch(() => {});
      }
    }
    await fs.rmdir(tempJobDir).catch(() => {});
    await fs.rmdir(completeJobDir).catch(() => {});
  } catch {
    // Never abort queue deletion if staging directory was not created yet.
  }
}

export async function deleteQueueItems(
  idsOrAll: string[] | "all",
  delFiles: boolean
): Promise<number> {
  assertWritesEnabled();
  const rows = await prisma.download.findMany({
    where: {
      status: { in: [...ACTIVE_QUEUE_STATUSES] },
      ...(idsOrAll === "all" ? {} : { id: { in: idsOrAll } }),
    },
  });
  if (rows.length === 0) return 0;

  let deleted = 0;
  for (const download of rows) {
    // 1. Signal active transfer/ffmpeg/yt-dlp abort BEFORE deleting DB row so no late "failed" write races.
    const settling = cancelActiveDownload(download.id);
    try {
      if (settling) {
        await Promise.race([
          settling.catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
        ]);
      }

      // 2. Clean staging artifacts for this job safely.
      await cleanupJobStagingDirectory(download.title, download.id, download.category);

      // 3. Optionally remove completed file if one already existed safely (never unlink shared files).
      if (delFiles && download.filePath) {
        const localBasePath = await getDownloadBasePath();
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
            id: { not: download.id },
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

      // 4. Delete DB row unconditionally (deleteMany handles already-removed rows idempotently).
      await prisma.download.deleteMany({ where: { id: download.id } });
      deleted++;
    } finally {
      // Clear tombstone on success or failure when no active worker owns it so a failed delete
      // never wedges a still-queued job permanently in `cancelledJobs`.
      if (!settling) clearCancelledDownload(download.id);
    }
  }
  if (deleted > 0) emitQueueUpdated("queue.deleted");
  return deleted;
}

export async function pauseQueueItems(ids: string[] | null): Promise<boolean> {
  assertWritesEnabled();
  if (ids === null) {
    clearQueueAutoResume();
    await prisma.config.upsert({
      where: { key: QUEUE_PAUSED_CONFIG_KEY },
      create: { key: QUEUE_PAUSED_CONFIG_KEY, value: "true" },
      update: { value: "true" },
    });
    setQueuePaused(true);
    emitQueueUpdated("queue.paused");
    return true;
  }
  const existing = await prisma.download.findMany({
    where: { id: { in: ids }, status: { in: [...ACTIVE_QUEUE_STATUSES] } },
    select: { id: true, status: true },
  });
  if (existing.length === 0) return false;

  // Actively transferring/converting jobs are aborted cleanly first so no late progress/failed write races.
  const activeRows = existing.filter(
    (row) => row.status === "downloading" || row.status === "converting"
  );
  for (const row of activeRows) {
    const settling = pauseActiveDownload(row.id);
    try {
      if (settling) {
        await Promise.race([
          settling.catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
        ]);
      }
      await prisma.download.updateMany({
        where: { id: row.id, status: { in: ["queued", "downloading", "converting"] } },
        data: { status: "paused", speed: BigInt(0) },
      });
    } finally {
      if (!settling) clearPausedDownload(row.id);
    }
  }

  await prisma.download.updateMany({
    where: { id: { in: ids }, status: "queued" },
    data: { status: "paused" },
  });
  emitQueueUpdated("item.paused");
  return true;
}

export async function resumeQueueItems(ids: string[] | null): Promise<boolean> {
  assertWritesEnabled();
  if (ids === null) {
    clearQueueAutoResume();
    await prisma.config.upsert({
      where: { key: QUEUE_PAUSED_CONFIG_KEY },
      create: { key: QUEUE_PAUSED_CONFIG_KEY, value: "false" },
      update: { value: "false" },
    });
    setQueuePaused(false);
    triggerDownloadProcessing();
    emitQueueUpdated("queue.resumed");
    return true;
  }
  const existing = await prisma.download.findMany({
    where: { id: { in: ids }, status: { in: [...ACTIVE_QUEUE_STATUSES] } },
    select: { id: true },
  });
  if (existing.length === 0) return false;
  const updated = await prisma.download.updateMany({
    where: { id: { in: ids }, status: "paused" },
    data: { status: "queued" },
  });
  if (updated.count > 0) {
    let globalPaused = isQueuePaused();
    if (!isQueuePausedHydrated()) {
      const row = await prisma.config.findUnique({
        where: { key: QUEUE_PAUSED_CONFIG_KEY },
        select: { value: true },
      });
      globalPaused = row?.value === "true";
      if (!isQueuePausedHydrated()) {
        setQueuePaused(globalPaused);
      } else {
        globalPaused = isQueuePaused();
      }
    }
    if (!globalPaused) {
      triggerDownloadProcessing();
    }
  }
  emitQueueUpdated("item.resumed");
  return true;
}

/** Pause the global queue for `minutes` (1..1440) with automatic resume, or resume immediately on 0. */
export async function pauseQueueForMinutes(minutes: number): Promise<void> {
  assertWritesEnabled();
  if (minutes === 0) {
    await resumeQueueItems(null);
    return;
  }
  await pauseQueueItems(null);
  scheduleQueueAutoResume(minutes, () => {
    if (!writesEnabled()) return;
    void resumeQueueItems(null).catch((error) => {
      logger.warn("Download", "Timed queue auto-resume failed", describeError(error));
    });
  });
}

export async function setQueuePriority(ids: string[], rawPriority: string): Promise<boolean> {
  assertWritesEnabled();
  const { priority, pause } = normalizeSabPriority(rawPriority);
  const existing = await prisma.download.findMany({
    where: { id: { in: ids }, status: { in: [...ACTIVE_QUEUE_STATUSES] } },
    select: { id: true },
  });
  if (existing.length === 0) return false;
  await prisma.download.updateMany({
    where: { id: { in: ids }, status: { in: [...ACTIVE_QUEUE_STATUSES] } },
    data: { priority },
  });
  if (pause) {
    await pauseQueueItems(ids);
  } else if (priority >= 2) {
    // Force priority unpauses selected paused items and wakes the supervisor even during global pause.
    await prisma.download.updateMany({
      where: { id: { in: ids }, status: "paused" },
      data: { status: "queued" },
    });
    triggerDownloadProcessing();
  }
  emitQueueUpdated("priority");
  return true;
}

/**
 * Reorder an active queue item by target 0-based index or target `nzo_id` (`SAB mode=switch` & UI reorder).
 * Adopts the target slot's priority band when crossing priorities so the visible position matches deterministically.
 */
export async function reorderQueueItem(id: string, target: number | string): Promise<boolean> {
  assertWritesEnabled();
  const rows = await prisma.download.findMany({
    where: { status: { in: [...ACTIVE_QUEUE_STATUSES] } },
    orderBy: [{ priority: "desc" }, { queueOrder: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: { id: true, priority: true },
  });
  const fromIndex = rows.findIndex((row) => row.id === id);
  if (fromIndex < 0) return false;

  let toIndex: number;
  if (typeof target === "number") {
    if (!Number.isSafeInteger(target) || target < 0) return false;
    toIndex = Math.min(rows.length - 1, target);
  } else {
    const trimmed = target.trim();
    if (/^\d+$/.test(trimmed)) {
      toIndex = Math.min(rows.length - 1, Number(trimmed));
    } else {
      toIndex = rows.findIndex((row) => row.id === trimmed);
      if (toIndex < 0) return false;
    }
  }
  if (fromIndex === toIndex) return true;

  const targetPriority = rows[toIndex].priority;
  const reordered = [...rows];
  const [moved] = reordered.splice(fromIndex, 1);
  reordered.splice(toIndex, 0, { ...moved, priority: targetPriority });

  await writeTransaction(async (tx) => {
    for (let index = 0; index < reordered.length; index++) {
      const entry = reordered[index];
      await tx.download.updateMany({
        where: { id: entry.id, status: { in: [...ACTIVE_QUEUE_STATUSES] } },
        data: {
          queueOrder: index,
          ...(entry.id === moved.id ? { priority: targetPriority } : {}),
        },
      });
    }
  });
  emitQueueUpdated("queue.reordered");
  return true;
}

/** Validate and persist a SABnzbd or UI speed limit (`"0"`, `"500K"`, `"5M"`, `"50%"`, `"100%"`). */
export async function setDownloadSpeedLimit(
  rawValue: string | null
): Promise<{ kbps: number; bytesPerSec: number } | null> {
  assertWritesEnabled();
  const currentRaw = await getSetting("download.speedLimitKbps").catch(() => null);
  const currentKbps = currentRaw ? Number(currentRaw) : 0;
  const kbps = parseSabSpeedLimitInput(rawValue, currentKbps > 0 ? currentKbps : undefined);
  if (kbps === null) return null;
  await prisma.config.upsert({
    where: { key: "download.speedLimitKbps" },
    create: { key: "download.speedLimitKbps", value: String(kbps) },
    update: { value: String(kbps) },
  });
  clearSettingsCache();
  emitQueueUpdated("speedlimit");
  return { kbps, bytesPerSec: kbps * 1024 };
}

export async function changeQueueCategory(ids: string[], category: string): Promise<boolean> {
  assertWritesEnabled();
  validateCategory(category);
  const updated = await prisma.download.updateMany({
    where: { id: { in: ids }, status: { in: [...ACTIVE_QUEUE_STATUSES] } },
    data: { category },
  });
  if (updated.count > 0) emitQueueUpdated("category");
  return updated.count > 0;
}
