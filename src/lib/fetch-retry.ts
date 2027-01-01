import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { isSafeDownloadUrl, SsrfBlockedError } from "@/lib/ip-safety";
import { pinnedPublicFetch } from "@/lib/pinned-fetch";
import { proxiedFetch } from "@/lib/proxy-fetch";
import type { RequestBudgetLike } from "@/types/budget";

/** Bounded retries for provider HTTP requests; response bodies need their own limit. */
export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  deadlineAt?: number;
  timeoutMs?: number;
  requestBudget?: RequestBudgetLike;
  /** Optional validated proxy URL for explicitly scoped streaming/geo-blocked provider requests. */
  proxyUrl?: string | null;
  /**
   * When true (and no proxyUrl is configured), resolve DNS once per attempt, reject
   * private/loopback/reserved IPs fail-closed, and pin the outbound socket to verified IPs.
   */
  pinDns?: boolean;
  /**
   * Default `"error"` rejects all redirects. `"manual"` returns 3xx responses so
   * allowlisted callers can validate every redirect target explicitly (never `"follow"`).
   */
  redirect?: "error" | "manual";
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 30_000;

export class FetchBudgetError extends Error {
  constructor() {
    super("Provider request deadline exceeded");
  }
}

/** One deadline and attempt counter shared across a complete provider operation. */
export class HttpRequestBudget implements RequestBudgetLike {
  readonly deadlineAt: number;
  private remaining: number;

  constructor(attempts = 10, timeoutMs = 15_000) {
    if (
      !Number.isSafeInteger(attempts) ||
      attempts < 1 ||
      attempts > 32 ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 15_000
    )
      throw new FetchBudgetError();
    this.remaining = attempts;
    this.deadlineAt = Date.now() + timeoutMs;
  }

  get remainingAttempts(): number {
    return this.remaining;
  }

  assertAvailable(): void {
    if (this.remaining <= 0 || Date.now() >= this.deadlineAt) {
      recordDecision(
        "request",
        Date.now() >= this.deadlineAt ? "deadline_exceeded" : "budget_exhausted",
        "unavailable"
      );
      throw new FetchBudgetError();
    }
  }

  takeAttempt(): void {
    this.assertAvailable();
    this.remaining--;
  }
}

/**
 * Derive a tightly capped child budget for optional secondary requests (e.g. best-effort
 * German localization) that still debits the parent budget on every attempt so cumulative
 * HTTP fan-out stays strictly bounded by the caller's contract.
 */
export function createSubBudget(
  parent: RequestBudgetLike,
  maxAttempts: number,
  maxTimeoutMs: number
): RequestBudgetLike {
  if (
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1 ||
    !Number.isSafeInteger(maxTimeoutMs) ||
    maxTimeoutMs < 1
  ) {
    throw new FetchBudgetError();
  }
  const deadlineAt = Math.min(parent.deadlineAt, Date.now() + maxTimeoutMs);
  let localRemaining = maxAttempts;
  return {
    get deadlineAt() {
      return Math.min(deadlineAt, parent.deadlineAt);
    },
    get remainingAttempts() {
      return Math.min(localRemaining, parent.remainingAttempts);
    },
    assertAvailable() {
      if (localRemaining <= 0 || Date.now() >= deadlineAt) {
        recordDecision(
          "request",
          Date.now() >= deadlineAt ? "deadline_exceeded" : "budget_exhausted",
          "unavailable"
        );
        throw new FetchBudgetError();
      }
      parent.assertAvailable();
    },
    takeAttempt() {
      this.assertAvailable();
      parent.takeAttempt();
      localRemaining--;
    },
  };
}

function isRetryable(status: number): boolean {
  return status === 429 || status >= 500;
}

function boundedInteger(value: number | undefined, fallback: number, upper: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(Math.trunc(value!), upper)) : fallback;
}

export function requestDeadline(options: RetryOptions = {}): number {
  const timeout = boundedInteger(
    options.timeoutMs,
    options.deadlineAt === undefined ? DEFAULT_TIMEOUT_MS : MAX_TIMEOUT_MS,
    MAX_TIMEOUT_MS
  );
  const callerDeadline = Number.isFinite(options.deadlineAt) ? options.deadlineAt! : Infinity;
  return Math.min(
    callerDeadline,
    options.requestBudget?.deadlineAt ?? Infinity,
    Date.now() + timeout
  );
}

async function waitWithinBudget(
  ms: number,
  deadlineAt: number,
  signal?: AbortSignal
): Promise<void> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0 || signal?.aborted) throw new FetchBudgetError();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new FetchBudgetError());
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      Math.min(ms, remaining)
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  if (Date.now() >= deadlineAt || signal?.aborted) throw new FetchBudgetError();
}

/** Retry transient headers responses only; never log URLs or provider error bodies. */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  options: RetryOptions = {}
): Promise<Response> {
  const maxRetries = boundedInteger(options.maxRetries, 2, 5);
  const baseDelayMs = boundedInteger(options.baseDelayMs, 250, 5_000);
  const maxDelayMs = boundedInteger(options.maxDelayMs, 2_000, 10_000);
  const deadlineAt = requestDeadline(options);

  if (options.pinDns && !options.proxyUrl && !isSafeDownloadUrl(url)) {
    throw new SsrfBlockedError("Blocked unsafe public target");
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0 || init.signal?.aborted) {
      recordDecision("request", "deadline_exceeded", "unavailable");
      throw new FetchBudgetError();
    }
    options.requestBudget?.takeAttempt();
    const controller = new AbortController();
    const signal = init.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new FetchBudgetError());
        }, remaining);
      });
      const redirectMode = options.redirect === "manual" ? "manual" : "error";
      const fetchInit: RequestInit = { ...init, redirect: redirectMode, signal };
      const executeRequest = () => {
        if (options.proxyUrl) return proxiedFetch(url, fetchInit, options.proxyUrl);
        if (options.pinDns) return pinnedPublicFetch(url, fetchInit);
        return fetch(url, fetchInit);
      };
      const response = await Promise.race([executeRequest(), timeout]);
      if (response.ok || !isRetryable(response.status) || attempt === maxRetries) {
        return response;
      }
      controller.abort();
      void response.body?.cancel().catch(() => {});
    } catch (error) {
      if (error instanceof SsrfBlockedError) {
        throw error;
      }
      if (error instanceof FetchBudgetError || init.signal?.aborted || Date.now() >= deadlineAt) {
        recordDecision("request", "deadline_exceeded", "unavailable");
        throw new FetchBudgetError();
      }
      if (attempt === maxRetries) throw new Error("Provider request failed after retries");
    } finally {
      if (timer) clearTimeout(timer);
    }
    options.requestBudget?.assertAvailable();
    const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    await waitWithinBudget(delay, deadlineAt, init.signal ?? undefined);
  }

  throw new Error("Provider request failed after retries");
}
