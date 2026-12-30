import * as fs from "fs/promises";
import { CredentialConfigurationError } from "@/lib/credential-settings";
import { ProxyConfigurationError, safeFetch, type ProxyScope } from "@/lib/http-transport";
import { BlockedTargetError, type HostLookupFn } from "@/lib/ip-safety";
import { safeTransferErrorCode, type TransferFailure } from "@/lib/download-failure";
import { createTransferFileHandle, finalizeTransferFiles } from "./download-transfer-io";
import {
  evaluateProgressiveResumeResponse,
  inspectExistingPartialFile,
  parseContentLengthHeader,
  prepareResumeRequest,
  validateChunkedRangeResponse,
  writeResumeSidecar,
  type ResumeValidator,
} from "./transfer-resume";
import {
  createAttemptTimers,
  DEFAULT_CDN_RETRY_DELAYS_MS,
  isRedirectTransferError,
  isRetryableTransferFailure,
  waitForTransferRetry,
} from "./transfer-retry";

const STALL_TIMEOUT_MS = 60_000;
/** Upper bound for a single media file transfer (32 GiB) to prevent disk exhaustion (CWE-400). */
export const DEFAULT_MAX_TRANSFER_BYTES = 32 * 1024 * 1024 * 1024;
/** Upper wall-clock bound for a single transfer (12 h) to prevent trickle-stream worker starvation. */
export const DEFAULT_MAX_TRANSFER_DURATION_MS = 12 * 60 * 60 * 1000;

export interface DownloadFileOptions {
  chunkSize?: number;
  retryDelaysMs?: readonly number[];
  stallTimeoutMs?: number;
  maxBytes?: number;
  maxDurationMs?: number;
  proxyScope?: ProxyScope;
  lookupHost?: HostLookupFn;
  pace?: (bytes: number, signal: AbortSignal) => Promise<void>;
  /** Worker-injected disk-space reservation hook invoked as soon as Content-Length is known. */
  reserveDiskSpace?: (expectedBytes: number) => Promise<void>;
  /** Resume from an existing validated partial file + `.resume.json` sidecar on disk. */
  resumeExisting?: boolean;
  /** Keep partial bytes + `.resume.json` on retryable failures or abort (restart/pause). */
  preservePartialOnRetryableFailure?: boolean;
  /** Mark sidecar `completed: true` on success (used by multi-half transports like YouTube). */
  markCompletedSidecar?: boolean;
}

/**
 * Null confirms byte transfer and file close, not media validation.
 * Supports bounded CDN retries with backoff, fail-closed non-retryable HTTP 3xx handling,
 * and validated `Range`/`If-Range` resume across retries and server restarts.
 */
export async function downloadFile(
  url: string,
  destPath: string,
  onProgress?: (
    percent: number,
    downloadedBytes: number,
    totalBytes: number,
    speed: number
  ) => Promise<void>,
  parentSignal?: AbortSignal,
  options?: DownloadFileOptions
): Promise<TransferFailure | null> {
  const retryDelays = options?.retryDelaysMs ?? DEFAULT_CDN_RETRY_DELAYS_MS;
  const stallTimeoutMs = options?.stallTimeoutMs ?? STALL_TIMEOUT_MS;
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_TRANSFER_BYTES;
  const maxDurationMs = options?.maxDurationMs ?? DEFAULT_MAX_TRANSFER_DURATION_MS;
  const sidecarPath = `${destPath}.resume.json`;

  const file = createTransferFileHandle(destPath);
  let completed = false;
  const startedAt = Date.now();
  const deadlineAt = startedAt + maxDurationMs;
  let failure: TransferFailure | null = null;
  let receivedBytes = 0;
  let downloadedBytes = 0;
  let expectedBytes: number | null = null;
  let httpStatus: number | null = null;
  let entityTag: string | null = null;
  let lastValidator: ResumeValidator | null = null;
  let resumedFromDisk = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  const resetProgressState = async () => {
    await file.destroy();
    downloadedBytes = 0;
    receivedBytes = 0;
    expectedBytes = null;
    entityTag = null;
    resumedFromDisk = false;
  };

  try {
    const chunkSize = options?.chunkSize;
    if (
      (chunkSize !== undefined &&
        (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > 10 * 1024 * 1024)) ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 ||
      !Number.isFinite(maxDurationMs) ||
      maxDurationMs <= 0
    ) {
      return (failure = {
        version: 1,
        phase: "request",
        reason: "invalid_range",
        code: "UNKNOWN",
        receivedBytes: 0,
        writtenBytes: 0,
        expectedBytes: null,
        httpStatus: null,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      });
    }

    if (options?.resumeExisting) {
      const existing = await inspectExistingPartialFile({
        destPath,
        sidecarPath,
        maxBytes,
        chunkSize,
      });
      if (existing.kind === "already-complete") {
        completed = true;
        downloadedBytes = existing.totalLength;
        expectedBytes = existing.totalLength;
        lastValidator = { etag: null, lastModified: null, totalLength: existing.totalLength };
        return (failure = null);
      }
      if (existing.kind === "resume") {
        file.fileCreated = true;
        downloadedBytes = existing.offset;
        receivedBytes = existing.offset;
        expectedBytes = existing.validator.totalLength;
        entityTag = existing.validator.etag;
        lastValidator = existing.validator;
        resumedFromDisk = true;
      } else if (existing.kind === "clean-stale") {
        await fs.unlink(destPath).catch(() => {});
        await fs.unlink(sidecarPath).catch(() => {});
      }
    }

    let lastProgressUpdate =
      expectedBytes && downloadedBytes > 0
        ? Math.floor((downloadedBytes / expectedBytes) * 100)
        : 0;
    let lastSpeedCheck = Date.now();
    let lastSpeedBytes = downloadedBytes;
    let currentSpeed = 0;
    let retryCount = 0;

    attemptLoop: while (true) {
      const attemptAbort = new AbortController();
      const onParentAbort = () => attemptAbort.abort();
      parentSignal?.addEventListener("abort", onParentAbort, { once: true });
      if (parentSignal?.aborted) attemptAbort.abort();

      const timers = createAttemptTimers(stallTimeoutMs, deadlineAt, attemptAbort);
      const recordFailure = (reason: TransferFailure["reason"], error?: unknown): TransferFailure =>
        (failure = {
          version: 1,
          phase: file.fileError ? file.fileErrorPhase : file.phase,
          reason:
            timers.overallTimedOut && !file.fileError
              ? "transfer_timeout"
              : timers.timedOut && !file.fileError
                ? "inactivity_timeout"
                : reason,
          code: isRedirectTransferError(error)
            ? "ERR_REDIRECT"
            : safeTransferErrorCode(file.fileError ?? error),
          receivedBytes,
          writtenBytes: downloadedBytes,
          expectedBytes,
          httpStatus,
          elapsedMs: Math.max(0, Date.now() - startedAt),
        });

      let attemptFailure: TransferFailure | null = null;
      let restartFromZeroImmediately = false;

      try {
        attemptAbort.signal.throwIfAborted();
        do {
          file.phase = "request";
          timers.resetStall();
          const offset = downloadedBytes;
          const prepared = await prepareResumeRequest({
            offset,
            fileCreated: file.fileCreated,
            chunkSize,
            entityTag,
            sidecarPath,
          });
          if (prepared.resetToZero) {
            await resetProgressState();
            lastProgressUpdate = 0;
          }

          let response: Response;
          try {
            response = await safeFetch(
              url,
              {
                // Manual redirect handling guarantees deterministic 3xx responses fail immediately
                // with `http_status` (0 retries) instead of surfacing as a retryable fetch error.
                redirect: "manual",
                signal: attemptAbort.signal,
                ...(Object.keys(prepared.headers).length > 0 ? { headers: prepared.headers } : {}),
              },
              {
                networkPolicy: "public",
                proxyScope: options?.proxyScope,
                lookupHost: options?.lookupHost,
              }
            );
          } catch (targetError) {
            if (
              targetError instanceof BlockedTargetError ||
              targetError instanceof ProxyConfigurationError ||
              targetError instanceof CredentialConfigurationError
            ) {
              attemptFailure = recordFailure("blocked_target", targetError);
              break;
            }
            throw targetError;
          }
          file.phase = "response";
          httpStatus = response.status;
          if (response.status >= 300 && response.status < 400) {
            void response.body?.cancel().catch(() => {});
            attemptFailure = recordFailure("http_status");
            break;
          }
          reader = response.body?.getReader();
          if (!response.ok || !response.body) {
            attemptFailure = recordFailure(response.ok ? "missing_body" : "http_status");
            break;
          }

          const parsedLength = parseContentLengthHeader(response);
          if (!parsedLength.ok) {
            attemptFailure = recordFailure("invalid_length");
            break;
          }
          const { reliable: reliableLength, length: contentLength } = parsedLength;
          const responseEtag = response.headers.get("etag");
          const responseLastModified = response.headers.get("last-modified");

          if (chunkSize) {
            const check = validateChunkedRangeResponse({
              status: response.status,
              contentRangeHeader: response.headers.get("content-range"),
              reliableLength,
              contentLength,
              offset,
              chunkSize,
              expectedBytes,
              maxBytes,
              entityTag,
              responseEtag,
            });
            if (!check.ok) {
              if (resumedFromDisk && offset > 0) {
                if (reader) {
                  await reader.cancel().catch(() => {});
                  reader.releaseLock();
                  reader = undefined;
                }
                await resetProgressState();
                lastProgressUpdate = 0;
                await fs.unlink(sidecarPath).catch(() => {});
                restartFromZeroImmediately = true;
                break;
              }
              attemptFailure = recordFailure(check.reason);
              break;
            }
            expectedBytes = check.total;
            entityTag = check.nextEntityTag;
            lastValidator = {
              etag: entityTag,
              lastModified: responseLastModified,
              totalLength: expectedBytes,
            };
            if (offset === 0) {
              await writeResumeSidecar(sidecarPath, lastValidator);
            }
            if (!file.stream) {
              await file.open(file.fileCreated ? (offset > 0 ? "a" : "w") : "wx", attemptAbort);
            }
          } else if (prepared.attemptingProgressiveResume && prepared.storedValidator) {
            const decision = evaluateProgressiveResumeResponse({
              status: response.status,
              contentRangeHeader: response.headers.get("content-range"),
              reliableLength,
              contentLength,
              offset,
              maxBytes,
              storedValidator: prepared.storedValidator,
              responseEtag,
              responseLastModified,
            });
            if (decision.action === "fail") {
              attemptFailure = recordFailure(decision.reason);
              break;
            }
            if (decision.action === "restart-zero-immediately") {
              if (reader) {
                await reader.cancel().catch(() => {});
                reader.releaseLock();
                reader = undefined;
              }
              await resetProgressState();
              lastProgressUpdate = 0;
              await fs.unlink(sidecarPath).catch(() => {});
              restartFromZeroImmediately = true;
              break;
            }
            if (decision.action === "restart-zero-from-200") {
              await resetProgressState();
              lastProgressUpdate = 0;
              expectedBytes = decision.expectedBytes;
              lastValidator = {
                etag: responseEtag,
                lastModified: responseLastModified,
                totalLength: expectedBytes,
              };
              await writeResumeSidecar(sidecarPath, lastValidator);
              await file.open("w", attemptAbort);
            } else {
              expectedBytes = decision.expectedBytes;
              lastValidator = prepared.storedValidator;
              if (!file.stream) await file.open("a", attemptAbort);
            }
          } else {
            expectedBytes = reliableLength ? contentLength : null;
            if (expectedBytes !== null && expectedBytes > maxBytes) {
              attemptFailure = recordFailure("size_limit_exceeded");
              break;
            }
            lastValidator = {
              etag: responseEtag,
              lastModified: responseLastModified,
              totalLength: expectedBytes,
            };
            await writeResumeSidecar(sidecarPath, lastValidator);
            if (!file.stream) await file.open(file.fileCreated ? "w" : "wx", attemptAbort);
          }

          if (expectedBytes !== null && expectedBytes > 0 && options?.reserveDiskSpace) {
            try {
              await options.reserveDiskSpace(expectedBytes);
            } catch (diskError) {
              attemptFailure = {
                ...recordFailure("insufficient_disk_space", diskError),
                code: "ENOSPC",
              };
              break;
            }
          }

          let responseBytes = 0;
          while (true) {
            file.phase = "body_read";
            const { done, value } = await reader!.read();
            attemptAbort.signal.throwIfAborted();
            timers.resetStall();
            if (done) break;
            receivedBytes += value.length;
            responseBytes += value.length;
            if (reliableLength && responseBytes > contentLength) {
              attemptFailure = recordFailure("length_overflow");
              break;
            }
            if (downloadedBytes + value.length > maxBytes) {
              attemptFailure = recordFailure("size_limit_exceeded");
              break;
            }
            await file.writeChunk(value);
            downloadedBytes += value.length;

            if (options?.pace && value.length > 0) {
              timers.pauseStall();
              try {
                await options.pace(value.length, attemptAbort.signal);
              } finally {
                if (!attemptAbort.signal.aborted) timers.resetStall();
              }
              attemptAbort.signal.throwIfAborted();
            }

            const now = Date.now();
            if (now - lastSpeedCheck >= 1000) {
              currentSpeed = Math.round(
                (downloadedBytes - lastSpeedBytes) / ((now - lastSpeedCheck) / 1000)
              );
              lastSpeedCheck = now;
              lastSpeedBytes = downloadedBytes;
            }
            if (expectedBytes && onProgress) {
              const percent = Math.floor((downloadedBytes / expectedBytes) * 100);
              if (percent > lastProgressUpdate) {
                lastProgressUpdate = percent;
                file.phase = "progress";
                timers.pauseStall();
                try {
                  await onProgress(percent, downloadedBytes, expectedBytes, currentSpeed);
                } catch {
                  /* Best-effort progress reporting. */
                } finally {
                  if (!attemptAbort.signal.aborted) timers.resetStall();
                }
              }
            }
          }

          if (attemptFailure) break;
          if (reliableLength && responseBytes !== contentLength) {
            attemptFailure = recordFailure("length_mismatch");
            break;
          }
          reader?.releaseLock();
          reader = undefined;
        } while (chunkSize && downloadedBytes < expectedBytes!);

        if (!attemptFailure && !restartFromZeroImmediately) {
          completed = await file.closeFinal();
          if (!completed || file.fileError || attemptAbort.signal.aborted) {
            attemptFailure = recordFailure("exception", file.fileError);
          } else {
            return (failure = null);
          }
        }
      } catch (error) {
        attemptFailure = recordFailure("exception", error);
      } finally {
        timers.clearAll();
        parentSignal?.removeEventListener("abort", onParentAbort);
        if (reader) {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
          reader = undefined;
        }
      }

      if (restartFromZeroImmediately) {
        if (retryCount >= retryDelays.length) return recordFailure("invalid_range");
        retryCount++;
        continue attemptLoop;
      }
      if (
        attemptFailure &&
        retryCount < retryDelays.length &&
        isRetryableTransferFailure(
          attemptFailure,
          Boolean(file.fileError),
          Boolean(parentSignal?.aborted)
        )
      ) {
        await file.closeForRetry();
        const waitOutcome = await waitForTransferRetry(
          retryDelays[retryCount++],
          deadlineAt,
          parentSignal
        );
        if (waitOutcome === "deadline") {
          timers.markOverallTimedOut();
          return recordFailure("transfer_timeout");
        }
        if (waitOutcome === "aborted") return recordFailure("exception");
        continue attemptLoop;
      }
      return attemptFailure ?? failure;
    }
  } finally {
    const hasResumableValidator = Boolean(
      lastValidator &&
      lastValidator.totalLength !== null &&
      lastValidator.totalLength > downloadedBytes &&
      (options?.chunkSize ||
        (lastValidator.etag !== null && !lastValidator.etag.startsWith("W/")) ||
        lastValidator.lastModified !== null)
    );
    const preservePartial = Boolean(
      options?.preservePartialOnRetryableFailure &&
      hasResumableValidator &&
      file.fileCreated &&
      downloadedBytes > 0 &&
      !file.fileError &&
      (Boolean(parentSignal?.aborted) ||
        (failure !== null && isRetryableTransferFailure(failure, false, false)))
    );
    await finalizeTransferFiles({
      completed,
      preservePartial,
      markCompletedSidecar: Boolean(options?.markCompletedSidecar),
      lastValidator,
      destPath,
      sidecarPath,
      file,
      failure,
    });
  }
}
