import * as fs from "fs/promises";
import { createWriteStream } from "fs";
import { assertSafePublicDownloadTarget, type HostLookupFn } from "@/lib/ip-safety";
import {
  safeTransferErrorCode,
  type TransferFailure,
  type TransferPhase,
} from "@/lib/download-failure";

// A CDN can stop sending bytes without closing the response or reporting an
// error; fetch has no built-in read/inactivity timeout. This existing timer
// also runs while file writes and progress persistence are awaited. Retain
// the phase instead of assuming that every timeout is a network stall.
const STALL_TIMEOUT_MS = 60_000;
const DEFAULT_CDN_RETRY_DELAYS_MS = [1_000, 3_000, 7_000] as const;
/** Upper bound for a single media file transfer (32 GiB) to prevent disk exhaustion (CWE-400). */
export const DEFAULT_MAX_TRANSFER_BYTES = 32 * 1024 * 1024 * 1024;
/** Upper wall-clock bound for a single transfer (12 h) to prevent trickle-stream worker starvation. */
export const DEFAULT_MAX_TRANSFER_DURATION_MS = 12 * 60 * 60 * 1000;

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

interface ResumeValidator {
  etag: string | null;
  lastModified: string | null;
  totalLength: number | null;
}

export interface DownloadFileOptions {
  chunkSize?: number;
  /** Bounded backoff delays (ms) for transient CDN retries; default `[1000, 3000, 7000]`. */
  retryDelaysMs?: readonly number[];
  /** Override inactivity stall timeout (ms) for tests; default 60s. */
  stallTimeoutMs?: number;
  /** Maximum total bytes written to disk for one transfer; default 32 GiB. */
  maxBytes?: number;
  /** Maximum overall wall-clock duration (ms) across retries; default 12 hours. */
  maxDurationMs?: number;
  /** Optional DNS lookup override for deterministic SSRF/unit testing. */
  lookupHost?: HostLookupFn;
  /** Optional cooperative bandwidth pacer called per written chunk (pauses stallTimer while pacing). */
  pace?: (bytes: number, signal: AbortSignal) => Promise<void>;
}

function isRetryableFailure(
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

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function closeStream(stream: ReturnType<typeof createWriteStream>): Promise<boolean> {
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

async function destroyStream(stream: ReturnType<typeof createWriteStream>): Promise<void> {
  await new Promise<void>((resolve) => {
    if (stream.closed) return resolve();
    stream.once("close", resolve);
    stream.destroy();
  });
}

async function writeResumeSidecar(sidecarPath: string, validator: ResumeValidator): Promise<void> {
  try {
    await fs.writeFile(sidecarPath, JSON.stringify(validator), "utf8");
  } catch {
    /* Resume validator sidecar is best-effort; missing sidecar simply falls back to byte-0 restart. */
  }
}

async function readResumeSidecar(sidecarPath: string): Promise<ResumeValidator | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(sidecarPath, "utf8")) as Partial<ResumeValidator>;
    return {
      etag: typeof parsed.etag === "string" ? parsed.etag : null,
      lastModified: typeof parsed.lastModified === "string" ? parsed.lastModified : null,
      totalLength:
        typeof parsed.totalLength === "number" && Number.isSafeInteger(parsed.totalLength)
          ? parsed.totalLength
          : null,
    };
  } catch {
    return null;
  }
}

/**
 * Null confirms byte transfer and file close, not media validation.
 * Supports bounded CDN retries with exponential backoff and validated `Range`/`If-Range`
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

  let fileStream: ReturnType<typeof createWriteStream> | undefined;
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

  const openFileStream = async (
    flags: "wx" | "w" | "a",
    attemptAbort: AbortController
  ): Promise<void> => {
    phase = "file_open";
    const stream = createWriteStream(destPath, { flags });
    fileStream = stream;
    stream.once("open", () => {
      fileCreated = true;
    });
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
      failure = {
        version: 1,
        phase: "request",
        reason: "invalid_range",
        code: "UNKNOWN",
        receivedBytes: 0,
        writtenBytes: 0,
        expectedBytes: null,
        httpStatus: null,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      };
      return failure;
    }

    let lastProgressUpdate = 0;
    let lastSpeedCheck = Date.now();
    let lastSpeedBytes = 0;
    let currentSpeed = 0;
    let entityTag: string | null = null;
    let retryCount = 0;

    attemptLoop: while (true) {
      const attemptAbort = new AbortController();
      const onParentAbort = () => attemptAbort.abort();
      parentSignal?.addEventListener("abort", onParentAbort, { once: true });
      if (parentSignal?.aborted) attemptAbort.abort();

      let timedOut = false;
      let overallTimedOut = false;
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      let overallTimer: ReturnType<typeof setTimeout> | undefined;
      const remainingDurationMs = deadlineAt - Date.now();
      if (remainingDurationMs <= 0) {
        overallTimedOut = true;
        attemptAbort.abort();
      } else {
        overallTimer = setTimeout(
          () => {
            overallTimedOut = true;
            attemptAbort.abort();
          },
          Math.min(remainingDurationMs, 2_147_483_647)
        );
      }
      const resetStallTimer = () => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          timedOut = true;
          attemptAbort.abort();
        }, stallTimeoutMs);
      };
      const recordFailure = (
        reason: TransferFailure["reason"],
        error?: unknown
      ): TransferFailure => {
        failure = {
          version: 1,
          phase: fileError ? fileErrorPhase : phase,
          reason:
            overallTimedOut && !fileError
              ? "transfer_timeout"
              : timedOut && !fileError
                ? "inactivity_timeout"
                : reason,
          code: safeTransferErrorCode(fileError ?? error),
          receivedBytes,
          writtenBytes: downloadedBytes,
          expectedBytes,
          httpStatus,
          elapsedMs: Math.max(0, Date.now() - startedAt),
        };
        return failure;
      };

      let attemptFailure: TransferFailure | null = null;
      let restartFromZeroImmediately = false;

      try {
        attemptAbort.signal.throwIfAborted();
        do {
          phase = "request";
          resetStallTimer();
          const offset = downloadedBytes;
          const headers: Record<string, string> = {};
          let attemptingProgressiveResume = false;
          let storedValidator: ResumeValidator | null = null;

          if (chunkSize) {
            headers.Range = `bytes=${offset}-${offset + chunkSize - 1}`;
            headers["Accept-Encoding"] = "identity";
            if (entityTag && !entityTag.startsWith("W/")) {
              headers["If-Range"] = entityTag;
            }
          } else if (offset > 0 && fileCreated) {
            storedValidator = await readResumeSidecar(sidecarPath);
            const ifRangeToken =
              storedValidator?.etag && !storedValidator.etag.startsWith("W/")
                ? storedValidator.etag
                : storedValidator?.lastModified;
            if (storedValidator && storedValidator.totalLength !== null && ifRangeToken) {
              attemptingProgressiveResume = true;
              headers.Range = `bytes=${offset}-`;
              headers["If-Range"] = ifRangeToken;
              headers["Accept-Encoding"] = "identity";
            } else {
              // No strong validator available: restart cleanly from byte 0 rather than risking corrupt concatenation.
              if (fileStream) {
                await destroyStream(fileStream);
                fileStream = undefined;
              }
              downloadedBytes = 0;
              receivedBytes = 0;
              lastProgressUpdate = 0;
              expectedBytes = null;
            }
          }

          try {
            await assertSafePublicDownloadTarget(
              url,
              options?.lookupHost ? { lookupHost: options.lookupHost } : undefined
            );
          } catch (targetError) {
            attemptFailure = recordFailure("blocked_target", targetError);
            break;
          }

          const response: Response = await fetch(url, {
            redirect: "error",
            signal: attemptAbort.signal,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
          });
          phase = "response";
          httpStatus = response.status;
          reader = response.body?.getReader();

          if (!response.ok || !response.body) {
            attemptFailure = recordFailure(response.ok ? "missing_body" : "http_status");
            break;
          }

          const lengthHeader = response.headers.get("content-length");
          const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
          const reliableLength = lengthHeader !== null && (!encoding || encoding === "identity");
          if (
            reliableLength &&
            (!/^\d+$/.test(lengthHeader) || !Number.isSafeInteger(Number(lengthHeader)))
          ) {
            attemptFailure = recordFailure("invalid_length");
            break;
          }
          const contentLength = reliableLength ? Number(lengthHeader) : 0;
          const responseEtag = response.headers.get("etag");
          const responseLastModified = response.headers.get("last-modified");

          if (chunkSize) {
            const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
              response.headers.get("content-range") ?? ""
            );
            const start = Number(range?.[1]);
            const end = Number(range?.[2]);
            const total = Number(range?.[3]);
            if (
              response.status !== 206 ||
              !reliableLength ||
              !range ||
              ![start, end, total].every(Number.isSafeInteger) ||
              total <= 0 ||
              start !== offset ||
              end !== Math.min(offset + chunkSize, total) - 1 ||
              end < start ||
              contentLength !== end - start + 1 ||
              (expectedBytes !== null && expectedBytes !== total) ||
              (offset > 0 && entityTag !== responseEtag)
            ) {
              attemptFailure = recordFailure("invalid_range");
              break;
            }
            expectedBytes = total;
            if (total > maxBytes) {
              attemptFailure = recordFailure("size_limit_exceeded");
              break;
            }
            if (offset === 0) entityTag = responseEtag;
            if (!fileStream) {
              await openFileStream(fileCreated ? "a" : "wx", attemptAbort);
            }
          } else if (attemptingProgressiveResume && storedValidator) {
            if (response.status === 206) {
              const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
                response.headers.get("content-range") ?? ""
              );
              const start = Number(range?.[1]);
              const end = Number(range?.[2]);
              const total = Number(range?.[3]);
              const etagMismatch =
                storedValidator.etag !== null &&
                responseEtag !== null &&
                responseEtag !== storedValidator.etag;
              const lastModMismatch =
                storedValidator.etag === null &&
                storedValidator.lastModified !== null &&
                responseLastModified !== null &&
                responseLastModified !== storedValidator.lastModified;

              if (
                !reliableLength ||
                !range ||
                ![start, end, total].every(Number.isSafeInteger) ||
                start !== offset ||
                total !== storedValidator.totalLength ||
                end !== total - 1 ||
                contentLength !== end - start + 1 ||
                etagMismatch ||
                lastModMismatch
              ) {
                // Validator or Content-Range changed: discard partial bytes and restart cleanly from byte 0.
                if (reader) {
                  await reader.cancel().catch(() => {});
                  reader.releaseLock();
                  reader = undefined;
                }
                if (fileStream) {
                  await destroyStream(fileStream);
                  fileStream = undefined;
                }
                downloadedBytes = 0;
                receivedBytes = 0;
                lastProgressUpdate = 0;
                expectedBytes = null;
                await fs.unlink(sidecarPath).catch(() => {});
                restartFromZeroImmediately = true;
                break;
              }
              expectedBytes = total;
              if (total > maxBytes) {
                attemptFailure = recordFailure("size_limit_exceeded");
                break;
              }
              if (!fileStream) {
                await openFileStream("a", attemptAbort);
              }
            } else if (response.status === 200) {
              // Server returned full representation (e.g. If-Range rejected changed ETag): restart cleanly at byte 0.
              if (fileStream) {
                await destroyStream(fileStream);
                fileStream = undefined;
              }
              downloadedBytes = 0;
              receivedBytes = 0;
              lastProgressUpdate = 0;
              expectedBytes = reliableLength ? contentLength : null;
              if (expectedBytes !== null && expectedBytes > maxBytes) {
                attemptFailure = recordFailure("size_limit_exceeded");
                break;
              }
              await writeResumeSidecar(sidecarPath, {
                etag: responseEtag,
                lastModified: responseLastModified,
                totalLength: expectedBytes,
              });
              await openFileStream("w", attemptAbort);
            } else {
              attemptFailure = recordFailure("http_status");
              break;
            }
          } else {
            expectedBytes = reliableLength ? contentLength : null;
            if (expectedBytes !== null && expectedBytes > maxBytes) {
              attemptFailure = recordFailure("size_limit_exceeded");
              break;
            }
            if (!chunkSize) {
              await writeResumeSidecar(sidecarPath, {
                etag: responseEtag,
                lastModified: responseLastModified,
                totalLength: expectedBytes,
              });
            }
            if (!fileStream) {
              await openFileStream(fileCreated ? "w" : "wx", attemptAbort);
            }
          }

          let responseBytes = 0;
          while (true) {
            phase = "body_read";
            const { done, value } = await reader!.read();
            attemptAbort.signal.throwIfAborted();
            resetStallTimer();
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
              fileStream!.write(Buffer.from(value), (error) => (error ? reject(error) : resolve()));
            });
            downloadedBytes += value.length;

            if (options?.pace && value.length > 0) {
              clearTimeout(stallTimer);
              stallTimer = undefined;
              try {
                await options.pace(value.length, attemptAbort.signal);
              } finally {
                if (!attemptAbort.signal.aborted) resetStallTimer();
              }
              attemptAbort.signal.throwIfAborted();
            }

            const now = Date.now();
            const timeDiff = now - lastSpeedCheck;
            if (timeDiff >= 1000) {
              const bytesDiff = downloadedBytes - lastSpeedBytes;
              currentSpeed = Math.round(bytesDiff / (timeDiff / 1000));
              lastSpeedCheck = now;
              lastSpeedBytes = downloadedBytes;
            }

            if (expectedBytes && onProgress) {
              const percent = Math.floor((downloadedBytes / expectedBytes) * 100);
              if (percent > lastProgressUpdate) {
                lastProgressUpdate = percent;
                phase = "progress";
                clearTimeout(stallTimer);
                stallTimer = undefined;
                try {
                  await onProgress(percent, downloadedBytes, expectedBytes, currentSpeed);
                } catch {
                  // Progress persistence is best-effort; never fail the transfer.
                } finally {
                  if (!attemptAbort.signal.aborted) resetStallTimer();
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
          completed = await closeStream(fileStream!);
          fileStream = undefined;
          if (!completed || fileError || attemptAbort.signal.aborted) {
            attemptFailure = recordFailure("exception", fileError);
          } else {
            failure = null;
            return null;
          }
        }
      } catch (error) {
        attemptFailure = recordFailure("exception", error);
      } finally {
        clearTimeout(stallTimer);
        clearTimeout(overallTimer);
        parentSignal?.removeEventListener("abort", onParentAbort);
        if (reader) {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
          reader = undefined;
        }
      }

      if (restartFromZeroImmediately) {
        if (retryCount >= retryDelays.length) {
          failure = recordFailure("invalid_range");
          return failure;
        }
        retryCount++;
        continue attemptLoop;
      }

      if (
        attemptFailure &&
        retryCount < retryDelays.length &&
        isRetryableFailure(attemptFailure, Boolean(fileError), Boolean(parentSignal?.aborted))
      ) {
        // Flush and close the partial file cleanly so the next attempt can append with Range resume.
        if (fileStream) {
          await closeStream(fileStream).catch(() => {});
          fileStream = undefined;
        }
        const remainingBeforeSleep = deadlineAt - Date.now();
        if (remainingBeforeSleep <= 0) {
          overallTimedOut = true;
          return recordFailure("transfer_timeout");
        }
        const delayMs = Math.min(retryDelays[retryCount++], remainingBeforeSleep);
        const waited = await sleepWithAbort(delayMs, parentSignal);
        if (!waited) {
          failure = recordFailure("exception");
          return failure;
        }
        if (Date.now() >= deadlineAt) {
          overallTimedOut = true;
          return recordFailure("transfer_timeout");
        }
        continue attemptLoop;
      }

      return attemptFailure ?? failure;
    }
  } finally {
    await fs.unlink(sidecarPath).catch(() => {});
    if (!completed) {
      if (fileStream) {
        await destroyStream(fileStream);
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
