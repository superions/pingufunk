import * as fs from "fs/promises";
import { createWriteStream, type WriteStream } from "fs";
import { isSafeDownloadUrl, SsrfBlockedError, type HostLookupFn } from "@/lib/ip-safety";
import { pinnedPublicFetch } from "@/lib/pinned-fetch";
import { proxiedFetch } from "@/lib/proxy-fetch";
import {
  SourceDownloadError,
  safeTransferErrorCode,
  type TransferFailure,
  type TransferPhase,
} from "@/lib/download-failure";
import {
  evaluateProgressiveResumeResponse,
  parseContentLengthHeader,
  prepareResumeRequest,
  validateChunkedRangeResponse,
  writeResumeSidecar,
} from "./transfer-resume";
import {
  closeWriteStream,
  createAttemptTimers,
  DEFAULT_CDN_RETRY_DELAYS_MS,
  destroyWriteStream,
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
  lookupHost?: HostLookupFn;
  /** Optional validated proxy URL for streaming/geo-blocked downloads (e.g. YouTube, ORF, SRF). */
  proxyUrl?: string | null;
  pace?: (bytes: number, signal: AbortSignal) => Promise<void>;
  /** Invoked once a positive declared byte size is known, before creating/appending the output file. */
  onContentLength?: (bytes: number) => Promise<void>;
}

/**
 * Null confirms byte transfer and file close, not media validation.
 * Supports bounded CDN retries with backoff and validated `Range`/`If-Range`
 * resume for progressive MP4 downloads (never mixing mismatched ETag/Last-Modified assets).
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

  let fileStream: WriteStream | undefined;
  let fileCreated = false;
  let completed = false;
  const startedAt = Date.now();
  const deadlineAt = startedAt + maxDurationMs;
  let phase: TransferPhase = "request";
  let failure: TransferFailure | null = null;
  let fileError: unknown;
  let fileErrorPhase: TransferPhase = "file_open";
  let receivedBytes = 0;
  let downloadedBytes = 0;
  let expectedBytes: number | null = null;
  let httpStatus: number | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  const openFileStream = async (flags: "wx" | "w" | "a", attemptAbort: AbortController) => {
    phase = "file_open";
    const stream = createWriteStream(destPath, { flags });
    fileStream = stream;
    stream.once("open", () => (fileCreated = true));
    stream.on("error", (error) => {
      fileError = error;
      fileErrorPhase = fileCreated
        ? phase === "file_finish"
          ? "file_finish"
          : "file_write"
        : "file_open";
      attemptAbort.abort();
    });
    await new Promise<void>((resolve, reject) => {
      stream.once("open", () => resolve());
      stream.once("error", reject);
    });
  };

  const resetProgressState = async () => {
    if (fileStream) {
      await destroyWriteStream(fileStream);
      fileStream = undefined;
    }
    downloadedBytes = 0;
    receivedBytes = 0;
    expectedBytes = null;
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

    let lastProgressUpdate = 0;
    let lastSpeedCheck = Date.now();
    let lastSpeedBytes = 0;
    let currentSpeed = 0;
    let entityTag: string | null = null;
    let retryCount = 0;
    let lastReportedContentLength = 0;

    const reportContentLength = async (bytes: number | null) => {
      if (!options?.onContentLength || bytes === null || bytes <= 0) return;
      if (bytes === lastReportedContentLength) return;
      await options.onContentLength(bytes);
      lastReportedContentLength = bytes;
    };

    attemptLoop: while (true) {
      const attemptAbort = new AbortController();
      const onParentAbort = () => attemptAbort.abort();
      parentSignal?.addEventListener("abort", onParentAbort, { once: true });
      if (parentSignal?.aborted) attemptAbort.abort();

      const timers = createAttemptTimers(stallTimeoutMs, deadlineAt, attemptAbort);
      const recordFailure = (reason: TransferFailure["reason"], error?: unknown): TransferFailure =>
        (failure = {
          version: 1,
          phase: fileError ? fileErrorPhase : phase,
          reason:
            timers.overallTimedOut && !fileError
              ? "transfer_timeout"
              : timers.timedOut && !fileError
                ? "inactivity_timeout"
                : reason,
          code: safeTransferErrorCode(fileError ?? error),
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
          phase = "request";
          timers.resetStall();
          const offset = downloadedBytes;
          const prepared = await prepareResumeRequest({
            offset,
            fileCreated,
            chunkSize,
            entityTag,
            sidecarPath,
          });
          if (prepared.resetToZero) {
            await resetProgressState();
            lastProgressUpdate = 0;
          }

          if (options?.proxyUrl && !isSafeDownloadUrl(url)) {
            attemptFailure = recordFailure("blocked_target", new Error("Blocked download target"));
            break;
          }

          // Use redirect:"manual" so HTTP 3xx fails fast in 1 attempt via non-retryable http_status
          // instead of throwing Undici's generic TypeError and triggering 3 wasted CDN retries.
          const reqInit: RequestInit = {
            redirect: "manual",
            signal: attemptAbort.signal,
            ...(Object.keys(prepared.headers).length > 0 ? { headers: prepared.headers } : {}),
          };
          let response: Response;
          try {
            response = options?.proxyUrl
              ? await proxiedFetch(url, reqInit, options.proxyUrl)
              : await pinnedPublicFetch(
                  url,
                  reqInit,
                  options?.lookupHost ? { lookupHost: options.lookupHost } : undefined
                );
          } catch (fetchError) {
            if (fetchError instanceof SsrfBlockedError) {
              attemptFailure = recordFailure("blocked_target", fetchError);
              break;
            }
            throw fetchError;
          }
          phase = "response";
          httpStatus = response.status;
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
              attemptFailure = recordFailure(check.reason);
              break;
            }
            expectedBytes = check.total;
            entityTag = check.nextEntityTag;
            await reportContentLength(expectedBytes);
            if (!fileStream) await openFileStream(fileCreated ? "a" : "wx", attemptAbort);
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
              await reportContentLength(expectedBytes);
              await writeResumeSidecar(sidecarPath, {
                etag: responseEtag,
                lastModified: responseLastModified,
                totalLength: expectedBytes,
              });
              await openFileStream("w", attemptAbort);
            } else {
              expectedBytes = decision.expectedBytes;
              // Offset bytes are already on disk (reflected in statfs.bavail); reserve only remaining bytes.
              await reportContentLength(
                expectedBytes !== null ? Math.max(0, expectedBytes - offset) : null
              );
              if (!fileStream) await openFileStream("a", attemptAbort);
            }
          } else {
            expectedBytes = reliableLength ? contentLength : null;
            if (expectedBytes !== null && expectedBytes > maxBytes) {
              attemptFailure = recordFailure("size_limit_exceeded");
              break;
            }
            await reportContentLength(expectedBytes);
            await writeResumeSidecar(sidecarPath, {
              etag: responseEtag,
              lastModified: responseLastModified,
              totalLength: expectedBytes,
            });
            if (!fileStream) await openFileStream(fileCreated ? "w" : "wx", attemptAbort);
          }

          let responseBytes = 0;
          while (true) {
            phase = "body_read";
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
            phase = "file_write";
            await new Promise<void>((resolve, reject) => {
              fileStream!.write(Buffer.from(value), (err) => (err ? reject(err) : resolve()));
            });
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
                phase = "progress";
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
          phase = "file_finish";
          completed = await closeWriteStream(fileStream!);
          fileStream = undefined;
          if (!completed || fileError || attemptAbort.signal.aborted) {
            attemptFailure = recordFailure("exception", fileError);
          } else {
            return (failure = null);
          }
        }
      } catch (error) {
        if (error instanceof SourceDownloadError) throw error;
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
          Boolean(fileError),
          Boolean(parentSignal?.aborted)
        )
      ) {
        if (fileStream) {
          await closeWriteStream(fileStream).catch(() => {});
          fileStream = undefined;
        }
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
    await fs.unlink(sidecarPath).catch(() => {});
    if (!completed) {
      if (fileStream) {
        await destroyWriteStream(fileStream);
        fileStream = undefined;
      }
      if (fileCreated) {
        await fs.unlink(destPath).catch((error: unknown) => {
          if (failure) failure.cleanupCode = safeTransferErrorCode(error);
        });
      }
    }
  }
}
