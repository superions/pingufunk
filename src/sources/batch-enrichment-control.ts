import { HttpRequestBudget } from "@/lib/fetch-retry";
import { createProcessSingleton } from "@/lib/process-singleton";
import type { RequestBudgetLike } from "@/types/budget";
import { DEFAULT_HTTP_ENRICHMENT_PROFILE } from "./types";

export const DEFAULT_BATCH_CONCURRENCY = 5;

export type ModuleSemaphore = {
  acquire(signal?: AbortSignal, deadlineAt?: number): Promise<boolean>;
  release(): void;
};

function createModuleSemaphore(limit: number): ModuleSemaphore {
  let active = 0;
  const waiters: Array<(acquired: boolean) => void> = [];
  return {
    acquire(signal?: AbortSignal, deadlineAt?: number): Promise<boolean> {
      if (signal?.aborted || (deadlineAt !== undefined && Date.now() >= deadlineAt)) {
        return Promise.resolve(false);
      }
      if (active < limit) {
        active++;
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waiter = (acquired: boolean) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", onCancel);
          resolve(acquired);
        };
        const onCancel = () => {
          const idx = waiters.indexOf(waiter);
          if (idx !== -1) waiters.splice(idx, 1);
          waiter(false);
        };
        waiters.push(waiter);
        signal?.addEventListener("abort", onCancel, { once: true });
        if (deadlineAt !== undefined) {
          timer = setTimeout(onCancel, Math.max(1, deadlineAt - Date.now()));
        }
      });
    },
    release(): void {
      const next = waiters.shift();
      if (next) next(true);
      else active = Math.max(0, active - 1);
    },
  };
}

/** Process-wide FIFO semaphore per source module capability cap across Next.js server chunks. */
export function getModuleEnrichmentSemaphore(
  moduleId: string,
  maxConcurrency: number
): ModuleSemaphore | null {
  const limit = Math.max(1, Math.trunc(maxConcurrency));
  if (limit >= DEFAULT_BATCH_CONCURRENCY) return null;
  const registry = createProcessSingleton(
    "sources.enrichmentSemaphores",
    () => new Map<string, ModuleSemaphore>()
  );
  const key = `${moduleId}:${limit}`;
  let semaphore = registry.get(key);
  if (!semaphore) {
    semaphore = createModuleSemaphore(limit);
    registry.set(key, semaphore);
  }
  return semaphore;
}

export class EnrichmentTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Source enrichment timeout after ${timeoutMs}ms`);
    this.name = "EnrichmentTimeoutError";
  }
}

export function isParentBudgetExhausted(budget: RequestBudgetLike | undefined): boolean {
  return budget !== undefined && (budget.remainingAttempts <= 0 || Date.now() >= budget.deadlineAt);
}

/** Derive an isolated per-item HttpRequestBudget capped by parent deadline, or `null` if depleted. */
export function createIsolatedItemBudget(
  parentBudget: RequestBudgetLike | undefined,
  attempts: number,
  timeoutMs: number
) {
  if (isParentBudgetExhausted(parentBudget)) return null;
  const reqMs = Number.isFinite(timeoutMs)
    ? Math.max(1, Math.min(Math.trunc(timeoutMs), 15_000))
    : DEFAULT_HTTP_ENRICHMENT_PROFILE.timeoutMs;
  const remMs = parentBudget ? parentBudget.deadlineAt - Date.now() : reqMs;
  if (remMs <= 0) return null;
  const effectiveTimeoutMs = Math.max(1, Math.min(reqMs, Math.trunc(remMs)));
  return {
    budget: new HttpRequestBudget(attempts, effectiveTimeoutMs),
    timeoutMs: effectiveTimeoutMs,
    clippedByParent: parentBudget !== undefined && remMs < reqMs,
  };
}

export async function withFirewallTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<T> {
  if (parentSignal?.aborted) {
    throw parentSignal.reason ?? new Error("Source enrichment aborted");
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let opPromise: Promise<T> | undefined;

  const guardPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(parentSignal?.reason ?? new Error("Source enrichment aborted"));
      controller.abort();
    };
    parentSignal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      // Reject before aborting so EnrichmentTimeoutError deterministically wins the race.
      reject(new EnrichmentTimeoutError(timeoutMs));
      controller.abort();
    }, timeoutMs);
  });
  void guardPromise.catch(() => undefined);

  try {
    opPromise = operation(controller.signal);
    return await Promise.race([opPromise, guardPromise]);
  } finally {
    clearTimeout(timer);
    if (onAbort) parentSignal?.removeEventListener("abort", onAbort);
    void opPromise?.catch(() => undefined);
  }
}
