import { isTestRuntime } from "@/lib/env";
import { SourceDownloadError } from "@/lib/download-failure";
import { emitQueueUpdated } from "@/lib/live-events";
import { productSettingsContext } from "@/lib/product-settings-context";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { MaintenanceModeError } from "@/lib/write-gate";
import { isRetryableTransferFailure } from "@/transports/transfer-retry";
import { WorkerOwnershipError, type WorkerLease } from "../worker-lease";

const DEFAULT_RETRY_BACKOFF_BASE_MS = 15_000;
const MAX_RETRY_BACKOFF_MS = 10 * 60 * 1000;

const RETRYABLE_JOB_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const PERMANENT_ERROR_MESSAGES = new Set([
  "Blocked download target",
  "Programme source no longer verified",
  "Wrong download source",
  "Queued source changed before transfer",
  "Invalid staging filename",
  "Invalid staged media file",
  "yt-dlp not available",
  "FFmpeg not available",
  "FFmpeg not available for stream remuxing",
  "YouTube media identity, rendition or audio is unconfirmed",
]);

const TRANSIENT_HLS_MESSAGES = new Set([
  "yt-dlp timed out after 10 minutes without output",
  "yt-dlp exceeded maximum 4-hour transfer duration",
  "Stream download failed",
  "HLS download failed",
]);

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "UND_ERR_SOCKET",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

export interface JobRetryPolicy {
  autoRetryMaxAttempts: number;
  resumeAcrossRestarts: boolean;
}

/** Read current auto-retry and cross-restart resume settings outside request ALS context. */
export async function readJobRetryPolicy(): Promise<JobRetryPolicy> {
  try {
    return await productSettingsContext.exit(async () => {
      const [maxAttemptsRaw, resumeRaw] = await Promise.all([
        getSetting("download.autoRetryMaxAttempts"),
        getSetting("download.resumeAcrossRestarts"),
      ]);
      return {
        autoRetryMaxAttempts: Number(
          configuredSetting("download.autoRetryMaxAttempts", maxAttemptsRaw)
        ),
        resumeAcrossRestarts:
          configuredSetting("download.resumeAcrossRestarts", resumeRaw) !== "false",
      };
    });
  } catch {
    return { autoRetryMaxAttempts: 2, resumeAcrossRestarts: true };
  }
}

/**
 * Determine whether a failed job attempt is transient and safe for bounded automatic retry.
 * Permanent errors (HTTP 3xx/400/401/403/404/410, SSRF blocked targets, ENOSPC, size limits,
 * invalid ranges, missing binaries, programme mismatch) always return `false`.
 */
export function isRetryableJobFailure(error: unknown): boolean {
  if (error instanceof WorkerOwnershipError || error instanceof MaintenanceModeError) {
    return false;
  }

  if (error instanceof SourceDownloadError) {
    if (error.message.includes("Insufficient free disk space")) return false;
    if (error.transferFailure) {
      const tf = error.transferFailure;
      if (
        tf.reason === "blocked_target" ||
        tf.reason === "insufficient_disk_space" ||
        tf.reason === "size_limit_exceeded" ||
        tf.reason === "invalid_range" ||
        tf.reason === "invalid_length" ||
        tf.reason === "length_overflow" ||
        tf.code === "ENOSPC" ||
        tf.code === "ERR_REDIRECT"
      ) {
        return false;
      }
      if (tf.reason === "http_status") {
        return tf.httpStatus !== null && RETRYABLE_JOB_HTTP_STATUSES.has(tf.httpStatus);
      }
      if (tf.reason === "transfer_timeout") return true;
      const isFilePhase =
        tf.phase === "file_open" || tf.phase === "file_write" || tf.phase === "file_finish";
      return isRetryableTransferFailure(tf, isFilePhase, false);
    }

    if (PERMANENT_ERROR_MESSAGES.has(error.message)) return false;
    if (TRANSIENT_HLS_MESSAGES.has(error.message)) return true;
    if (/^yt-dlp exited with code (?:null|-?\d+)$/.test(error.message)) return true;
    return false;
  }

  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_ERROR_CODES.has(code)) return true;
  }

  return false;
}

/**
 * Exponential retry backoff (`15s * 2^(attempt-1)`, capped at 10 min).
 * Test runtimes may set `PINGUFUNK_JOB_RETRY_BASE_MS` (`10..15000`) for deterministic tests.
 */
export function computeRetryBackoffMs(attemptNumber: number): number {
  let baseMs = DEFAULT_RETRY_BACKOFF_BASE_MS;
  if (isTestRuntime() && process.env.PINGUFUNK_JOB_RETRY_BASE_MS) {
    const parsed = Number(process.env.PINGUFUNK_JOB_RETRY_BASE_MS);
    if (Number.isSafeInteger(parsed) && parsed >= 10 && parsed <= DEFAULT_RETRY_BACKOFF_BASE_MS) {
      baseMs = parsed;
    }
  }
  const exponent = Math.max(0, Math.min(10, Math.trunc(attemptNumber) - 1));
  return Math.min(MAX_RETRY_BACKOFF_MS, baseMs * 2 ** exponent);
}

/** Re-queue a transiently failed job with bounded `retryCount` and `nextRetryAt` under the worker lease. */
export async function scheduleJobAutoRetry(params: {
  downloadId: string;
  nextAttempt: number;
  delayMs: number;
  errorMessage: string;
  lease: WorkerLease;
}): Promise<Date | null> {
  const nextRetryAt = new Date(Date.now() + params.delayMs);
  const updated = await params.lease.mutate((tx) =>
    tx.download.updateMany({
      where: {
        id: params.downloadId,
        status: { in: ["queued", "downloading", "converting"] },
      },
      data: {
        status: "queued",
        retryCount: params.nextAttempt,
        nextRetryAt,
        error: params.errorMessage,
        speed: BigInt(0),
        completedAt: null,
      },
    })
  );
  if (updated.count === 0) return null;
  emitQueueUpdated("retry_scheduled");
  return nextRetryAt;
}
