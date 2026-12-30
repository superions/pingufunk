import { databaseProvider, prisma } from "@/lib/db";
import { getDownloadPathMapping } from "@/lib/env";
import type { Prisma } from "../../generated/sqlite/client";
import { allDownloads, type DownloadRead } from "@/lib/download-read";
import {
  getDownloadBasePath,
  publicDownloadCategory,
  reportedStoragePath,
} from "@/lib/download-paths";
import {
  isQueuePausedHydrated,
  QUEUE_PAUSED_CONFIG_KEY,
  setQueuePaused,
} from "@/server/download-worker-state";
import { getActiveSpeedLimitBytesPerSec } from "@/lib/bandwidth-pacer";
import {
  ACTIVE_QUEUE_STATUSES,
  formatSabnzbdTimeleft,
  formatSabPriorityLabel,
  formatSabSpeed,
  getDiskSpaceMetrics,
  getSabWarnings,
  type HistoryItem,
  type QueueItem,
  type SabnzbdFullStatus,
  type SabnzbdHistory,
  type SabnzbdQueue,
} from "./sab-status";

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
    // Priority-first, explicit queueOrder, then FIFO; unique tie-breaker makes ordering stable on both backends.
    orderBy:
      kind === "queue"
        ? [{ priority: "desc" }, { queueOrder: "asc" }, { createdAt: "asc" }, { id: "asc" }]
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
  const [
    { downloads, summaryRows, queuePaused, noofslots, noofslots_total, start, limit },
    disk,
    activeSpeedLimitBytes,
  ] = await Promise.all([
    readDownloads("queue", options),
    getDiskSpaceMetrics(),
    getActiveSpeedLimitBytesPerSec().catch(() => 0),
  ]);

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
    speedlimit: activeSpeedLimitBytes > 0 ? String(Math.round(activeSpeedLimitBytes / 1024)) : "0",
    speedlimit_abs: String(activeSpeedLimitBytes),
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
      speedlimit: queue.speedlimit,
      speedlimit_abs: queue.speedlimit_abs,
      mbleft: queue.mbleft,
      mb: queue.mb,
      noofslots: queue.noofslots_total,
      state: queue.status,
      have_warnings: String(getSabWarnings().length),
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
      storagePath = reportedStoragePath(d.filePath, downloadBasePath, getDownloadPathMapping());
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
