import { prisma, databaseProvider } from "@/lib/db";
import type { Prisma } from "../../generated/sqlite/client";
import { allDownloads, type DownloadRead } from "@/lib/download-read";
import { createHash, randomUUID } from "crypto";
import { createEnqueueIntent } from "./enqueue-intent";
import { applySourceAdmission } from "@/lib/source-admission";
import { releaseSourceAdmission } from "./source-enqueue";
import { serialSqliteEnqueue } from "@/lib/serial-enqueue";
import { assertWritesEnabled } from "@/lib/write-gate";
import {
  cancelActiveDownload,
  isQueuePaused,
  isQueuePausedHydrated,
  QUEUE_PAUSED_CONFIG_KEY,
  setQueuePaused,
} from "@/server/download-worker-state";
import { isValidDownloadCategory, parseCategoryListSetting } from "@/lib/download-path-input";
import { emitQueueUpdated } from "@/lib/live-events";
import { configuredSetting } from "@/lib/settings-schema";
import * as fs from "node:fs/promises";
import path from "node:path";
import {
  assertLocalFileSafeForRemoval,
  categoryDirectory,
  getDownloadBasePath,
  InvalidDownloadInputError,
  jobDirectoryName,
  localFilePathForRemoval,
  publicDownloadCategory,
  reportedStoragePath,
  UnsafeDownloadPathError,
  validateCategory,
  validateReleaseTitle,
} from "@/lib/download-paths";
export { parseNzbContent } from "./nzb-release";
import {
  serializeJobSpec,
  readPersistedJobSpec,
  isPairedProgrammeJobSpec,
  type JobSpec,
} from "@/lib/job-spec";

const STANDARD_SAB_CATEGORIES = [
  "sonarr",
  "tv",
  "radarr",
  "movies",
  "sonarr_blackhole",
  "radarr_blackhole",
] as const;

const ACTIVE_QUEUE_STATUSES = ["queued", "downloading", "converting", "paused"] as const;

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

function formatSabPriorityLabel(priority: number, status: string): string {
  if (status === "paused") return "Paused";
  if (priority >= 2) return "Force";
  if (priority === 1) return "High";
  if (priority <= -1) return "Low";
  return "Normal";
}

function formatSabSpeed(bytesPerSec: number): string {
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

export async function addToQueue(
  url: string,
  title: string,
  category: string,
  mediaExpectations?: JobSpec,
  enqueueKey?: string,
  options?: { priority?: number; paused?: boolean }
): Promise<{ id: string }> {
  assertWritesEnabled();
  validateCategory(category);
  validateReleaseTitle(title);
  const priority = options?.priority ?? 0;
  const initialStatus: "queued" | "paused" = options?.paused ? "paused" : "queued";
  const admit = releaseSourceAdmission(url, mediaExpectations);
  const data = {
    id: randomUUID(),
    title,
    url,
    category,
    status: initialStatus,
    progress: 0,
    priority,
    mediaExpectations: mediaExpectations === undefined ? null : serializeJobSpec(mediaExpectations),
  };
  const download =
    enqueueKey !== undefined
      ? await createEnqueueIntent(data, enqueueKey, admit)
      : await (async () => {
          if (!admit) {
            if (databaseProvider === "sqlite") return prisma.download.create({ data });
            // A statement result after reconnect is not a durable admission
            // receipt. Like typed/keyed jobs, legacy PG jobs acknowledge COMMIT
            // before returning their UUID or waking either source worker.
            await prisma.$prepareMutation();
            return prisma.$transaction((tx) => tx.download.create({ data }));
          }
          const admission = await admit();
          const paired = isPairedProgrammeJobSpec(mediaExpectations);
          if (paired && databaseProvider === "postgresql") await prisma.$prepareMutation();
          const persist = () =>
            prisma.$transaction(async (tx) => {
              if (paired && databaseProvider === "postgresql") {
                // Native Sonarr searches both member episodes independently.
                // Lock this complete intent, not a half-episode or a new receipt store.
                const lock = createHash("sha256")
                  .update(
                    JSON.stringify([data.url, data.title, data.category, data.mediaExpectations])
                  )
                  .digest()
                  .readBigInt64BE();
                await tx.$queryRaw`SELECT pg_advisory_xact_lock(${lock})::text`;
              }
              await applySourceAdmission(tx, admission);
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
      startDownloadProcessing().catch(() => console.error("Failed to start download processing"));
    })
    .catch(() => {
      console.error("Failed to load download manager");
    });
}

interface QueueSummaryRow {
  status: string;
  totalSize: bigint;
  downloadedBytes: bigint;
  speed: bigint;
}

/**
 * Aggregate SABnzbd header metrics across the entire active queue (not just the requested page).
 */
function aggregateQueueTotals(rows: readonly QueueSummaryRow[]): {
  totalBytesAll: number;
  remainingBytesAll: number;
  activeSpeedBytes: number;
  hasActiveTransfer: boolean;
} {
  let totalBytesAll = 0;
  let remainingBytesAll = 0;
  let activeSpeedBytes = 0;
  let hasActiveTransfer = false;

  for (const row of rows) {
    if (row.status === "downloading" || row.status === "converting") {
      hasActiveTransfer = true;
    }
    const totalSizeNum = Number(row.totalSize);
    const downloadedBytesNum = Number(row.downloadedBytes);
    const speedNum = Number(row.speed);
    const safeTotal = Number.isFinite(totalSizeNum) ? Math.max(0, totalSizeNum) : 0;
    const safeDownloaded = Number.isFinite(downloadedBytesNum)
      ? Math.max(0, downloadedBytesNum)
      : 0;
    totalBytesAll += safeTotal;
    remainingBytesAll += Math.max(0, safeTotal - safeDownloaded);
    if (row.status === "downloading" && Number.isFinite(speedNum) && speedNum > 0) {
      activeSpeedBytes += speedNum;
    }
  }

  return { totalBytesAll, remainingBytesAll, activeSpeedBytes, hasActiveTransfer };
}

async function readDownloads(kind: "queue" | "history", options: DownloadRead) {
  const status = {
    in: kind === "queue" ? [...ACTIVE_QUEUE_STATUSES] : ["completed", "failed"],
  };
  const where: Prisma.DownloadWhereInput = {
    AND: [
      { status },
      ...(options.statuses.length ? [{ status: { in: options.statuses } }] : []),
      ...(options.ids.length ? [{ id: { in: options.ids } }] : []),
      ...(options.categories.length
        ? [
            {
              OR: options.categories.flatMap((category) => [
                { category },
                { category: { startsWith: `${category}/` } },
              ]),
            },
          ]
        : []),
      ...(options.search
        ? [
            {
              title: {
                contains: options.search,
                ...(databaseProvider === "postgresql" ? { mode: "insensitive" as const } : {}),
              },
            },
          ]
        : []),
    ],
  };
  const args: Prisma.DownloadFindManyArgs = {
    where,
    skip: options.start,
    ...(options.limit > 0 ? { take: options.limit } : {}),
    // Priority-first FIFO for active queue; unique tie-breaker makes ordering stable on both backends.
    orderBy:
      kind === "queue"
        ? [{ priority: "desc" }, { createdAt: "asc" }, { id: "asc" }]
        : [{ completedAt: { sort: "desc", nulls: "last" } }, { id: "asc" }],
    omit: {
      url: true,
      mediaExpectations: true,
      mediaValidation: true,
    },
  };
  if (
    options.limit === 0 &&
    options.start === 0 &&
    !options.categories.length &&
    !options.ids.length &&
    !options.search &&
    !options.statuses.length
  ) {
    if (kind === "queue") {
      const [downloads, pausedRow] = await Promise.all([
        prisma.download.findMany(args),
        prisma.config.findUnique({
          where: { key: QUEUE_PAUSED_CONFIG_KEY },
          select: { value: true },
        }),
      ]);
      return {
        downloads,
        summaryRows: downloads as QueueSummaryRow[],
        queuePaused: pausedRow?.value === "true",
        noofslots: downloads.length,
        noofslots_total: downloads.length,
        start: 0,
        limit: 0,
      };
    }
    const downloads = await prisma.download.findMany(args);
    return {
      downloads,
      summaryRows: [] as QueueSummaryRow[],
      queuePaused: false,
      noofslots: downloads.length,
      noofslots_total: downloads.length,
      start: 0,
      limit: 0,
    };
  }
  // Count, summary totals, pause state and rows share one read snapshot so paginated
  // SABnzbd responses never report contradictory totals or page-only header sums.
  return prisma.$transaction(
    async (tx) => {
      const noofslots = await tx.download.count({ where });
      if (kind === "queue") {
        const summaryRows = await tx.download.findMany({
          where: { status },
          select: { status: true, totalSize: true, downloadedBytes: true, speed: true },
        });
        const downloads = await tx.download.findMany(args);
        const pausedRow = await tx.config.findUnique({
          where: { key: QUEUE_PAUSED_CONFIG_KEY },
          select: { value: true },
        });
        return {
          downloads,
          summaryRows,
          queuePaused: pausedRow?.value === "true",
          noofslots,
          noofslots_total: summaryRows.length,
          start: options.start,
          limit: options.limit,
        };
      }
      const noofslots_total = await tx.download.count({ where: { status } });
      const downloads = await tx.download.findMany(args);
      return {
        downloads,
        summaryRows: [] as QueueSummaryRow[],
        queuePaused: false,
        noofslots,
        noofslots_total,
        start: options.start,
        limit: options.limit,
      };
    },
    { isolationLevel: "Serializable" }
  );
}

export async function getQueue(options: DownloadRead = allDownloads): Promise<SabnzbdQueue> {
  const [{ downloads, summaryRows, queuePaused, noofslots, noofslots_total, start, limit }, disk] =
    await Promise.all([readDownloads("queue", options), getDiskSpaceMetrics()]);

  if (!isQueuePausedHydrated()) {
    setQueuePaused(queuePaused);
  }

  const { totalBytesAll, remainingBytesAll, activeSpeedBytes, hasActiveTransfer } =
    aggregateQueueTotals(summaryRows);

  const slots: QueueItem[] = downloads.map((d) => {
    let statusText = "Queued";
    if (d.status === "downloading") {
      statusText = "Downloading";
    } else if (d.status === "converting") {
      statusText = "Extracting";
    } else if (d.status === "paused") {
      statusText = "Paused";
    }

    const totalSizeNum = Number(d.totalSize);
    const downloadedBytesNum = Number(d.downloadedBytes);
    const speedNum = Number(d.speed);

    const remainingBytes = Math.max(0, totalSizeNum - downloadedBytesNum);
    const totalMb = (Math.max(0, totalSizeNum) / 1024 / 1024).toFixed(1);
    const speedMbps = (Math.max(0, speedNum) / 1024 / 1024).toFixed(1);

    const timeleft =
      d.status === "downloading" && speedNum > 0
        ? formatSabnzbdTimeleft(Math.round(remainingBytes / speedNum))
        : "0:00:00";

    return {
      nzo_id: d.id,
      filename: d.title,
      status: statusText,
      percentage: d.progress.toString(),
      timeleft,
      cat: publicDownloadCategory(d.category),
      mb: totalMb,
      mbleft: (remainingBytes / 1024 / 1024).toFixed(1),
      speed: d.status === "downloading" ? `${speedMbps} MB/s` : "",
      priority: formatSabPriorityLabel(d.priority, d.status),
    };
  });

  const paused = queuePaused;
  const state: "Downloading" | "Paused" | "Idle" = hasActiveTransfer
    ? "Downloading"
    : paused
      ? "Paused"
      : "Idle";

  return {
    slots,
    noofslots,
    noofslots_total,
    start,
    limit,
    status: state,
    paused,
    speed: formatSabSpeed(activeSpeedBytes),
    kbpersec: (activeSpeedBytes / 1024).toFixed(1),
    mb: (totalBytesAll / 1024 / 1024).toFixed(2),
    mbleft: (remainingBytesAll / 1024 / 1024).toFixed(2),
    ...disk,
  };
}

export async function getFullStatus(): Promise<SabnzbdFullStatus> {
  const queue = await getQueue();
  return {
    status: {
      paused: queue.paused,
      speed: queue.speed,
      kbpersec: queue.kbpersec,
      mbleft: queue.mbleft,
      mb: queue.mb,
      noofslots: queue.noofslots_total,
      state: queue.status,
      have_warnings: "0",
      diskspace1: queue.diskspace1,
      diskspace2: queue.diskspace2,
      diskspacetotal1: queue.diskspacetotal1,
      diskspacetotal2: queue.diskspacetotal2,
    },
  };
}

export async function getHistory(options: DownloadRead = allDownloads): Promise<SabnzbdHistory> {
  const downloadBasePath = await getDownloadBasePath();
  const { downloads, noofslots, noofslots_total, start, limit } = await readDownloads(
    "history",
    options
  );

  const slots: HistoryItem[] = downloads.map((d) => {
    // SABnzbd returns the folder path, not the file path
    // Sonarr scans this folder for video files
    let storagePath = "";
    if (d.filePath) {
      storagePath = reportedStoragePath(
        d.filePath,
        downloadBasePath,
        process.env.DOWNLOAD_FOLDER_PATH_MAPPING
      );
    }

    return {
      nzo_id: d.id,
      name: d.title,
      status: d.status === "completed" ? "Completed" : "Failed",
      completed: d.completedAt ? Math.floor(d.completedAt.getTime() / 1000) : 0,
      category: publicDownloadCategory(d.category),
      storage: storagePath,
      bytes: Number(d.size),
      fail_message: d.error || "",
    };
  });

  return { slots, noofslots, noofslots_total, start, limit };
}

/** Non-recursively remove a job's own empty directory strictly beneath its category root. */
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

async function cleanupJobStagingDirectory(
  title: string,
  id: string,
  category: string
): Promise<void> {
  try {
    const basePath = await getDownloadBasePath();
    const tempPath = process.env.DOWNLOAD_TEMP_PATH || path.join(basePath, "incomplete");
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
  }
  if (deleted > 0) emitQueueUpdated("queue.deleted");
  return deleted;
}

export async function pauseQueueItems(ids: string[] | null): Promise<boolean> {
  assertWritesEnabled();
  if (ids === null) {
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
    select: { id: true },
  });
  if (existing.length === 0) return false;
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
    await prisma.download.updateMany({
      where: { id: { in: ids }, status: "queued" },
      data: { status: "paused" },
    });
  }
  emitQueueUpdated("priority");
  return true;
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

/** Combine standard SAB categories + configured `download.categories` + distinct active DB categories. */
export async function getAvailableCategories(): Promise<string[]> {
  const { getSetting } = await import("@/lib/settings");
  const seen = new Set<string>(STANDARD_SAB_CATEGORIES);
  const ordered: string[] = [...STANDARD_SAB_CATEGORIES];

  const rawConfigured = await getSetting("download.categories");
  if (rawConfigured !== null) {
    const configured = configuredSetting("download.categories", rawConfigured);
    for (const category of parseCategoryListSetting(configured) ?? []) {
      if (!seen.has(category)) {
        seen.add(category);
        ordered.push(category);
      }
    }
  }

  try {
    const distinctRows = await prisma.download.findMany({
      distinct: ["category"],
      select: { category: true },
    });
    for (const row of distinctRows) {
      const pub = publicDownloadCategory(row.category);
      if (pub !== "default" && isValidDownloadCategory(pub) && !seen.has(pub)) {
        seen.add(pub);
        ordered.push(pub);
      }
    }
  } catch {
    // Keep standard + configured categories even if DB read is mocked or empty.
  }

  return ordered;
}

export async function getCategoriesResponse(): Promise<{ categories: string[] }> {
  const categories = await getAvailableCategories();
  return { categories: ["*", ...categories] };
}

export async function getConfigResponse(): Promise<object> {
  const { getSetting } = await import("@/lib/settings");
  const [downloadPathSetting, categories] = await Promise.all([
    getSetting("download.path"),
    getAvailableCategories(),
  ]);
  const downloadPath = downloadPathSetting || process.env.DOWNLOAD_FOLDER_PATH || "/downloads";

  return {
    config: {
      misc: {
        complete_dir: downloadPath,
        enable_tv_sorting: false,
        enable_movie_sorting: false,
        pre_check: false,
        history_retention: "-1",
        history_retention_option: "all",
      },
      categories: categories.map((name) => ({
        name,
        pp: "",
        script: "Default",
        dir: "",
        priority: -100,
      })),
      sorters: [],
    },
  };
}
