import type { WriteStream } from "fs";
import { sleepWithAbort } from "@/lib/abort-sleep";
import type { TransferFailure } from "@/lib/download-failure";

export const DEFAULT_CDN_RETRY_DELAYS_MS = [1_000, 3_000, 7_000] as const;

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const RETRYABLE_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

/** Detect deterministic redirect errors so they are never classified as transient exceptions. */
export function isRedirectTransferError(error: unknown): boolean {
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor && typeof cursor === "object"; depth++) {
    const code = (cursor as { code?: unknown }).code;
    if (code === "ERR_REDIRECT" || code === "UND_ERR_REDIRECT") return true;
    const message = (cursor as { message?: unknown }).message;
    if (typeof message === "string" && /\bunexpected redirect\b|\bredirect\b/i.test(message)) {
      return true;
    }
    try {
      cursor = (cursor as { cause?: unknown }).cause;
    } catch {
      return false;
    }
  }
  return false;
}

/** Decide whether a failed HTTP/socket transfer attempt is safe to retry with backoff. */
export function isRetryableTransferFailure(
  failure: TransferFailure,
  hasFileError: boolean,
  parentAborted: boolean
): boolean {
  if (parentAborted || hasFileError) return false;
  if (failure.reason === "http_status") {
    if (failure.httpStatus === null) return false;
    // Deterministic 3xx redirects and 4xx client errors (except 429) must never be retried.
    if (failure.httpStatus >= 300 && failure.httpStatus < 400) return false;
    return RETRYABLE_HTTP_STATUSES.has(failure.httpStatus);
  }
  if (failure.reason === "inactivity_timeout" || failure.reason === "length_mismatch") {
    return true;
  }
  if (failure.reason === "exception") {
    if (failure.code === "ERR_REDIRECT") return false;
    if (RETRYABLE_ERROR_CODES.has(failure.code)) return true;
    return (
      failure.code === "UNKNOWN" &&
      (failure.phase === "request" || failure.phase === "response" || failure.phase === "body_read")
    );
  }
  return false;
}

/** Sleep for the bounded retry delay without exceeding the overall transfer deadline. */
export async function waitForTransferRetry(
  delayMs: number,
  deadlineAt: number,
  parentSignal?: AbortSignal
): Promise<"retry" | "aborted" | "deadline"> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) return "deadline";
  const waited = await sleepWithAbort(Math.min(delayMs, remaining), parentSignal);
  if (!waited) return "aborted";
  if (Date.now() >= deadlineAt) return "deadline";
  return "retry";
}

/** Flush and close a write stream; resolves `true` only when `finish` fired before `close`. */
export function closeWriteStream(stream: WriteStream): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (stream.closed) return resolve(true);
    let finished = false;
    stream.once("finish", () => {
      finished = true;
    });
    stream.once("close", () => resolve(finished));
    stream.end();
  });
}

/** Destroy a write stream and wait for the underlying descriptor to close. */
export function destroyWriteStream(stream: WriteStream): Promise<void> {
  return new Promise<void>((resolve) => {
    if (stream.closed) return resolve();
    stream.once("close", resolve);
    stream.destroy();
  });
}

/** Create stall + overall deadline timers wired to one per-attempt AbortController. */
export function createAttemptTimers(
  stallTimeoutMs: number,
  deadlineAt: number,
  attemptAbort: AbortController
) {
  let timedOut = false;
  let overallTimedOut = false;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let overallTimer: ReturnType<typeof setTimeout> | undefined;
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    overallTimedOut = true;
    attemptAbort.abort();
  } else {
    overallTimer = setTimeout(
      () => {
        overallTimedOut = true;
        attemptAbort.abort();
      },
      Math.min(remaining, 2_147_483_647)
    );
  }
  return {
    get timedOut() {
      return timedOut;
    },
    get overallTimedOut() {
      return overallTimedOut;
    },
    markOverallTimedOut() {
      overallTimedOut = true;
    },
    resetStall() {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        timedOut = true;
        attemptAbort.abort();
      }, stallTimeoutMs);
    },
    pauseStall() {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    },
    clearAll() {
      clearTimeout(stallTimer);
      clearTimeout(overallTimer);
    },
  };
}
