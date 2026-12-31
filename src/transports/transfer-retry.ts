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

/** Decide whether a failed HTTP/socket transfer attempt is safe to retry with backoff. */
export function isRetryableTransferFailure(
  failure: TransferFailure,
  hasFileError: boolean,
  parentAborted: boolean
): boolean {
  if (parentAborted || hasFileError) return false;
  if (failure.reason === "http_status") {
    return failure.httpStatus !== null && RETRYABLE_HTTP_STATUSES.has(failure.httpStatus);
  }
  if (failure.reason === "inactivity_timeout" || failure.reason === "length_mismatch") {
    return true;
  }
  if (failure.reason === "exception") {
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
