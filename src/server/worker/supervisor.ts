import { prisma } from "@/lib/db";
import { productSettingsContext } from "@/lib/product-settings-context";
import { configuredSetting } from "@/lib/settings-schema";
import { assertWritesEnabled, writesEnabled } from "@/lib/write-gate";
import { getSetting } from "@/lib/settings";
import { describeError, logger } from "@/lib/logger";
import {
  downloadSourceFamilies,
  downloadWorkerFamily,
  TRANSPORT_REGISTRY,
} from "@/transports/dispatch";
import type { JobTransport } from "@/types/provider";
import { acquireWorkerLease, isLeaseFatalError, type WorkerLease } from "../worker-lease";
import { pruneDownloadHistory } from "../history-retention";
import {
  hydrateQueuePausedFromDb,
  markAsFailed,
  recoverInterruptedDownloads,
  runtime,
} from "./recovery";
import { processOwnedDownload } from "./job-runner";

/** One delayed wakeup reconciles durable outcomes; it never re-enqueues a job. */
function scheduleQueueRecovery(): void {
  if (runtime.shuttingDown || runtime.drainRequested || !writesEnabled() || runtime.recoveryTimer)
    return;
  runtime.recoveryTimer = setTimeout(() => {
    runtime.recoveryTimer = undefined;
    if (runtime.shuttingDown || runtime.drainRequested || !writesEnabled()) return;
    void startDownloadProcessing().catch((error) => {
      logger.error("Download", "Queue recovery deferred; will reconcile again", {
        ...describeError(error),
      });
    });
  }, 30_000);
  runtime.recoveryTimer.unref();
}

function scheduleDelayedRetryWakeup(nextRetryAt: Date): void {
  if (runtime.shuttingDown || runtime.drainRequested || !writesEnabled()) return;
  clearTimeout(runtime.retryTimer);
  const delayMs = Math.max(50, Math.min(nextRetryAt.getTime() - Date.now(), 2_147_483_647));
  runtime.retryTimer = setTimeout(() => {
    runtime.retryTimer = undefined;
    if (runtime.shuttingDown || runtime.drainRequested || !writesEnabled()) return;
    void startDownloadProcessing().catch((error) => {
      logger.error("Download", "Scheduled retry wakeup failed; will reconcile again", {
        ...describeError(error),
      });
    });
  }, delayMs);
  runtime.retryTimer.unref();
}

export async function startDownloadProcessing(): Promise<void> {
  assertWritesEnabled();
  if (runtime.shuttingDown) throw new Error("Worker is shutting down");
  await hydrateQueuePausedFromDb();
  // Admissions stay durable while an operator waits for existing transfers.
  // Only the new process after rollout may schedule those queued jobs again.
  if (runtime.drainRequested) return;
  if (runtime.queuePaused) {
    // Even while globally paused, run boot recovery for interrupted downloads and allow Force jobs.
    const now = new Date();
    const [interrupted, forced] = await Promise.all([
      prisma.download.findFirst({
        where: { status: { in: ["downloading", "converting"] } },
        select: { id: true },
      }),
      prisma.download.findFirst({
        where: {
          status: "queued",
          priority: { gte: 2 },
          OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
        },
        select: { id: true },
      }),
    ]);
    if (!interrupted && !forced) return;
  }
  if (runtime.processingPromise) {
    // A new queue row can arrive just after the last empty poll. Run one
    // additional pass after the current drain rather than losing that wakeup.
    runtime.rerunRequested = true;
    return runtime.processingPromise;
  }
  clearTimeout(runtime.recoveryTimer);
  runtime.recoveryTimer = undefined;
  clearTimeout(runtime.retryTimer);
  runtime.retryTimer = undefined;

  runtime.processingPromise = (async () => {
    try {
      do {
        runtime.rerunRequested = false;
        await processQueue();
      } while (runtime.rerunRequested && !runtime.drainRequested && !runtime.shuttingDown);
    } catch (error) {
      // Wake the same fenced drain after a transient failure, not the failed
      // transfer. It rereads terminal outcomes before advancing existing queued
      // jobs. No enqueue or automatic retransmission is performed here.
      scheduleQueueRecovery();
      throw error;
    } finally {
      runtime.processingPromise = null;
    }
  })();
  return runtime.processingPromise;
}

async function processQueue(): Promise<void> {
  let lease: WorkerLease | null = null;
  while (!runtime.shuttingDown && !runtime.drainRequested && !lease) {
    lease = await acquireWorkerLease();
    if (!lease) {
      runtime.ownershipState = "waiting";
      if (
        !(await prisma.download.findFirst({
          where: runtime.queuePaused
            ? {
                OR: [
                  { status: { in: ["downloading", "converting"] } },
                  { status: "queued", priority: { gte: 2 } },
                ],
              }
            : { status: { in: ["queued", "downloading", "converting"] } },
          select: { id: true },
        }))
      )
        return;
      // Waiting follows only a proved busy lease, never an ambiguous DB mutation.
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  if (!lease) return;
  runtime.activeLease = lease;
  runtime.ownershipState = "held";
  const active = new Map<string, { family: JobTransport; work: Promise<void> }>();
  const finished: Array<{ id: string; family: JobTransport; failed: boolean; error?: unknown }> =
    [];
  let deferredJobError: unknown;
  let wake: (() => void) | undefined;
  try {
    for (const [id, error] of runtime.pendingFailures) {
      const row = await prisma.download.findUnique({ where: { id } });
      if (row && ["queued", "downloading", "converting"].includes(row.status))
        await markAsFailed(id, error, lease);
      else runtime.pendingFailures.delete(id);
    }
    await recoverInterruptedDownloads(lease);
    while (!runtime.shuttingDown) {
      lease.checkTransfer();
      // Scan past a busy source's backlog: a slow YouTube transfer must never
      // occupy the Mediathek worker. Exclude active/scanned IDs explicitly instead
      // of relying on a Prisma cursor row that may leave `status: "queued"` mid-scan.
      const scannedIds = new Set<string>([
        ...active.keys(),
        ...runtime.cancelledJobs,
        ...runtime.pausedJobs,
      ]);
      runtime.workerLimits = Object.fromEntries(
        await productSettingsContext.exit(() =>
          Promise.all(
            Object.values(TRANSPORT_REGISTRY).map(async (descriptor) => [
              descriptor.id,
              Number(
                configuredSetting(
                  descriptor.parallelSettingKey,
                  await getSetting(descriptor.parallelSettingKey)
                )
              ),
            ])
          )
        )
      ) as Record<JobTransport, number>;
      const available = new Map(
        downloadSourceFamilies.map((family) => [
          family,
          Math.max(
            0,
            runtime.workerLimits[family] -
              [...active.values()].filter((entry) => entry.family === family).length
          ),
        ])
      );
      const now = new Date();
      for (
        let page = 0;
        page < 50 &&
        [...available.values()].some((slots) => slots > 0) &&
        !runtime.shuttingDown &&
        !runtime.drainRequested;
        page++
      ) {
        const excludeIds = [...scannedIds];
        const queued = await prisma.download.findMany({
          where: {
            ...(runtime.queuePaused
              ? { status: "queued", priority: { gte: 2 } }
              : { status: "queued" }),
            OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
            ...(excludeIds.length > 0 ? { id: { notIn: excludeIds } } : {}),
          },
          orderBy: [
            { priority: "desc" },
            { queueOrder: "asc" },
            { createdAt: "asc" },
            { id: "asc" },
          ],
          take: 100,
        });
        for (const job of queued) {
          scannedIds.add(job.id);
          if (runtime.drainRequested || runtime.shuttingDown) break;
          if (runtime.queuePaused && job.priority < 2) break;
          // Admission precedes the asynchronous status write. A subsequent scan
          // must not start the same still-queued row a second time.
          if (
            active.has(job.id) ||
            runtime.cancelledJobs.has(job.id) ||
            runtime.pausedJobs.has(job.id)
          ) {
            continue;
          }
          const family = downloadWorkerFamily(job.url, job.mediaExpectations);
          const slots = available.get(family) ?? 0;
          if (slots <= 0) continue;
          available.set(family, slots - 1);
          runtime.sourceWorkers.add(family);
          const work = processOwnedDownload(job.id, lease, family);
          // Keep settled failures observed until every transfer has drained.
          // No lease release or startup recovery while any transfer is alive.
          active.set(job.id, { family, work });
          void work.then(
            () => {
              finished.push({ id: job.id, family, failed: false });
              wake?.();
            },
            (error: unknown) => {
              finished.push({ id: job.id, family, failed: true, error });
              wake?.();
            }
          );
        }
        if (queued.length < 100) break;
      }
      if (!active.size) {
        // Arm a bounded wakeup timer when auto-retry jobs are waiting for their backoff window.
        if (!runtime.shuttingDown && !runtime.drainRequested) {
          const nextDelayed = await prisma.download.findFirst({
            where: {
              ...(runtime.queuePaused
                ? { status: "queued", priority: { gte: 2 } }
                : { status: "queued" }),
              nextRetryAt: { gt: new Date() },
            },
            orderBy: { nextRetryAt: "asc" },
            select: { nextRetryAt: true },
          });
          if (nextDelayed?.nextRetryAt) {
            scheduleDelayedRetryWakeup(nextDelayed.nextRetryAt);
          }
        }
        break;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!finished.length)
          await new Promise<void>((resolve) => {
            // One completion handler per transfer; repeated polls must not attach
            // unbounded Promise.race listeners to a long-running source download.
            wake = resolve;
            timer = setTimeout(resolve, 1000);
          });
        for (const result of finished.splice(0)) {
          active.delete(result.id);
          if (![...active.values()].some((entry) => entry.family === result.family))
            runtime.sourceWorkers.delete(result.family);
          if (result.failed) {
            if (lease.ownershipLost || isLeaseFatalError(result.error)) {
              throw result.error;
            }
            // Isolate non-fatal per-job errors (e.g. transient DB failure in markAsFailed)
            // so unrelated parallel transfers finish cleanly before recovery reconciles.
            deferredJobError ??= result.error;
            logger.error("Download", "Isolated job failure; keeping parallel transfers alive", {
              jobId: result.id,
              ...describeError(result.error),
            });
          }
        }
      } finally {
        wake = undefined;
        clearTimeout(timer);
      }
    }
    if (deferredJobError !== undefined) {
      throw deferredJobError;
    }
    if (!runtime.shuttingDown && writesEnabled()) {
      await pruneDownloadHistory(lease).catch((error: unknown) => {
        logger.warn("Download", "Post-drain history retention failed", {
          ...describeError(error),
        });
      });
    }
  } finally {
    if (active.size) lease.abort();
    await Promise.allSettled([...active.values()].map((entry) => entry.work));
    runtime.sourceWorkers.clear();
    // Transfers/children have settled before ownership can pass to another process.
    try {
      await lease.release();
    } finally {
      runtime.activeLease = null;
      runtime.ownershipState = "idle";
    }
  }
}

/** Stop scheduling, finish both owned transfers and release their fence.
 * Unlike shutdown, this leaves partial files, media children and the HTTP app
 * alive. No automatic resume: the operator must observe idle before rollout.
 */
export async function drainDownloadProcessing(): Promise<void> {
  runtime.drainRequested = true;
  clearTimeout(runtime.recoveryTimer);
  runtime.recoveryTimer = undefined;
  clearTimeout(runtime.retryTimer);
  runtime.retryTimer = undefined;
  await runtime.processingPromise;
}

/** Stop scheduling and abort only this process's transfers; do not re-grab. */
export async function shutdownDownloadProcessing(): Promise<void> {
  runtime.shuttingDown = true;
  clearTimeout(runtime.recoveryTimer);
  runtime.recoveryTimer = undefined;
  clearTimeout(runtime.retryTimer);
  runtime.retryTimer = undefined;
  runtime.activeLease?.abort();
  await runtime.processingPromise;
}

/** The app composes background cleanup; the queue never needs source-specific shutdown branches. */
export function installWorkerShutdownHandlers(stopBackground?: () => Promise<void>): void {
  if (runtime.shutdownHandlersInstalled) return;
  runtime.shutdownHandlersInstalled = true;
  // SIGTERM retains bounded cancellation. A planned update first requests this
  // non-aborting drain and waits for idle; it must not sacrifice active bytes.
  process.on("SIGUSR2", () => {
    void drainDownloadProcessing().catch((error) => {
      logger.error(
        "Download",
        "Planned drain failed; inspect durable state before rollout",
        describeError(error)
      );
    });
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      // This exact process owns the worker and tools. If persistence is unavailable,
      // leave expiry/recovery to the next owner instead of pretending a release.
      const limit = setTimeout(() => process.exit(1), 12_000);
      void Promise.all([shutdownDownloadProcessing(), stopBackground?.()])
        .then(async () => {
          await prisma.$disconnect();
          clearTimeout(limit);
          process.exit(signal === "SIGINT" ? 130 : 143);
        })
        .catch(() => {
          clearTimeout(limit);
          process.exit(1);
        });
    });
}
