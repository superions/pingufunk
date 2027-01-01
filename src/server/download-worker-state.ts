import type { JobTransport } from "@/types/provider";
import type { WorkerLease } from "./worker-lease";
import { createProcessSingleton } from "@/lib/process-singleton";
import { DEFAULT_PRODUCT_SETTINGS, DOWNLOAD_WORKER_SETTINGS } from "@/lib/settings-schema";

// One fenced supervisor with independently configured transport capacities.
const defaultWorkerLimits = (): Record<JobTransport, number> =>
  Object.fromEntries(
    Object.entries(DOWNLOAD_WORKER_SETTINGS).map(([family, key]) => [
      family,
      Number(DEFAULT_PRODUCT_SETTINGS[key]),
    ])
  ) as Record<JobTransport, number>;

// Semaphore implementation for limiting concurrent downloads
class Semaphore {
  private permits: number;
  private queue: Array<() => void> = [];

  constructor(permits: number) {
    this.permits = permits;
  }

  async acquire(): Promise<void> {
    if (this.permits > 0) {
      this.permits--;
      return;
    }

    return new Promise((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    this.permits++;
    const next = this.queue.shift();
    if (next) {
      this.permits--;
      next();
    }
  }
}

interface DownloadWorkerState {
  semaphore: Semaphore;
  processingPromise: Promise<void> | null;
  rerunRequested: boolean;
  recoveryTimer?: ReturnType<typeof setTimeout>;
  activeLease: WorkerLease | null;
  shuttingDown: boolean;
  drainRequested: boolean;
  ownershipState: "idle" | "waiting" | "held" | "lost";
  directWork: Set<Promise<void>>;
  pendingFailures: Map<string, string>;
  activeControllers: Map<string, AbortController>;
  activeWork: Map<string, Promise<void>>;
  cancelledJobs: Set<string>;
  pausedJobs: Set<string>;
  queuePaused: boolean;
  queuePausedHydrated: boolean;
  sourceWorkers: Set<JobTransport>;
  workerLimits: Record<JobTransport, number>;
  shutdownHandlersInstalled: boolean;
}

/** Next instrumentation and route bundles must drain the same process-local worker.
 * This shared slot is not cross-process ownership; the database lease still fences all writes.
 */
export function getDownloadWorkerState(): DownloadWorkerState {
  return createProcessSingleton<DownloadWorkerState>("server.downloadWorker", () => ({
    // Direct diagnostic execution still acquires the entire supervisor lease.
    semaphore: new Semaphore(1),
    processingPromise: null,
    rerunRequested: false,
    activeLease: null,
    shuttingDown: false,
    drainRequested: false,
    ownershipState: "idle",
    directWork: new Set(),
    // Unknown writes pause this drain until its interrupted jobs can be reconciled.
    pendingFailures: new Map(),
    activeControllers: new Map(),
    activeWork: new Map(),
    cancelledJobs: new Set(),
    pausedJobs: new Set(),
    queuePaused: false,
    queuePausedHydrated: false,
    sourceWorkers: new Set(),
    workerLimits: defaultWorkerLimits(),
    shutdownHandlersInstalled: false,
  }));
}

/** Durable Config key storing the global SABnzbd queue pause state (`"true"` / `"false"`). */
export const QUEUE_PAUSED_CONFIG_KEY = "internal.queue.paused";

/** Global queue pause state (SABnzbd `mode=pause` / `mode=resume`). */
export function isQueuePaused(): boolean {
  return getDownloadWorkerState().queuePaused;
}

export function isQueuePausedHydrated(): boolean {
  return getDownloadWorkerState().queuePausedHydrated;
}

export function setQueuePaused(paused: boolean): void {
  const runtime = getDownloadWorkerState();
  runtime.queuePaused = paused;
  runtime.queuePausedHydrated = true;
}

/**
 * Abort an actively running download job in-process so deletion stops transfers/subprocesses
 * immediately without writing a late "failed" status. Returns the settling promise when active.
 */
export function cancelActiveDownload(downloadId: string): Promise<void> | null {
  const runtime = getDownloadWorkerState();
  runtime.pausedJobs.delete(downloadId);
  runtime.cancelledJobs.add(downloadId);
  runtime.pendingFailures.delete(downloadId);
  const controller = runtime.activeControllers.get(downloadId);
  if (controller && !controller.signal.aborted) {
    controller.abort(new Error("Download cancelled"));
  }
  return runtime.activeWork.get(downloadId) ?? null;
}

/** Release cancellation tombstone once a non-running queued job row is deleted from the DB. */
export function clearCancelledDownload(downloadId: string): void {
  getDownloadWorkerState().cancelledJobs.delete(downloadId);
}

/**
 * Abort an actively downloading job so `pauseQueueItems` transitions it cleanly to `paused`
 * without marking it failed. Returns the settling promise when active.
 */
export function pauseActiveDownload(downloadId: string): Promise<void> | null {
  const runtime = getDownloadWorkerState();
  if (runtime.cancelledJobs.has(downloadId)) return runtime.activeWork.get(downloadId) ?? null;
  runtime.pausedJobs.add(downloadId);
  runtime.pendingFailures.delete(downloadId);
  const controller = runtime.activeControllers.get(downloadId);
  if (controller && !controller.signal.aborted) {
    controller.abort(new Error("Download paused"));
  }
  return runtime.activeWork.get(downloadId) ?? null;
}

/** Release a pause marker once a job is paused without active work or resumed to queued. */
export function clearPausedDownload(downloadId: string): void {
  getDownloadWorkerState().pausedJobs.delete(downloadId);
}
