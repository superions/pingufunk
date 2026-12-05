import * as fs from "fs/promises";
import { createWriteStream } from "fs";
import {
  safeTransferErrorCode,
  type TransferFailure,
  type TransferPhase,
} from "./download-failure";

// A CDN can stop sending bytes without closing the response or reporting an
// error; fetch has no built-in read/inactivity timeout. This existing timer
// also runs while file writes and progress persistence are awaited. Retain
// the phase instead of assuming that every timeout is a network stall.
const STALL_TIMEOUT_MS = 60_000;

/** Null confirms byte transfer and file close, not media validation. Failures
 * retain only the closed diagnostic contract; raw exceptions never escape. */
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
  options?: { chunkSize: number }
): Promise<TransferFailure | null> {
  const abortController = new AbortController();
  const abort = () => abortController.abort();
  parentSignal?.addEventListener("abort", abort, { once: true });
  if (parentSignal?.aborted) abort();
  let fileStream: ReturnType<typeof createWriteStream> | undefined;
  let fileCreated = false;
  let completed = false;
  const startedAt = Date.now();
  let phase: TransferPhase = "request";
  let failure: TransferFailure | null = null;
  let fileError: unknown;
  let fileErrorPhase: TransferPhase = "file_open";
  let timedOut = false;
  let receivedBytes = 0;
  let downloadedBytes = 0;
  let expectedBytes: number | null = null;
  let httpStatus: number | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const fail = (reason: TransferFailure["reason"], error?: unknown): void => {
    // File errors abort an outstanding network read too. Keep their original
    // phase/code rather than blaming the resulting fetch AbortError.
    failure = {
      version: 1,
      phase: fileError ? fileErrorPhase : phase,
      reason: timedOut && !fileError ? "inactivity_timeout" : reason,
      code: safeTransferErrorCode(fileError ?? error),
      receivedBytes,
      writtenBytes: downloadedBytes,
      expectedBytes,
      httpStatus,
      elapsedMs: Math.max(0, Date.now() - startedAt),
    };
  };
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const resetStallTimer = () => {
    // This existing timer also runs during writes/progress persistence. Record
    // the phase, not an unproven claim that the network itself stalled.
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      timedOut = true;
      abortController.abort();
    }, STALL_TIMEOUT_MS);
  };

  try {
    abortController.signal.throwIfAborted();
    const chunkSize = options?.chunkSize;
    if (
      chunkSize !== undefined &&
      (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > 10 * 1024 * 1024)
    ) {
      fail("invalid_range");
      return failure;
    }
    let lastProgressUpdate = 0;
    let lastSpeedCheck = Date.now();
    let lastSpeedBytes = 0;
    let currentSpeed = 0;
    let entityTag: string | null = null;
    do {
      phase = "request";
      resetStallTimer();
      const offset = downloadedBytes;
      const response: Response = await fetch(url, {
        redirect: "error",
        signal: abortController.signal,
        ...(chunkSize
          ? {
              headers: {
                Range: `bytes=${offset}-${offset + chunkSize - 1}`,
                "Accept-Encoding": "identity",
                ...(entityTag && !entityTag.startsWith("W/") ? { "If-Range": entityTag } : {}),
              },
            }
          : {}),
      });
      phase = "response";
      httpStatus = response.status;
      reader = response.body?.getReader();

      if (!response.ok || !response.body) {
        fail(response.ok ? "missing_body" : "http_status");
        return failure;
      }

      const lengthHeader = response.headers.get("content-length");
      const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
      // Fetch may decode an encoded body: its wire Content-Length is not the
      // resulting file length. Compare only an unencoded, fully valid length.
      const reliableLength = lengthHeader !== null && (!encoding || encoding === "identity");
      if (
        reliableLength &&
        (!/^\d+$/.test(lengthHeader) || !Number.isSafeInteger(Number(lengthHeader)))
      ) {
        fail("invalid_length");
        return failure;
      }
      const contentLength = reliableLength ? Number(lengthHeader) : 0;
      if (chunkSize) {
        // YouTube's progressive streams require small HTTP requests. Never accept
        // an ignored/shifted range or concatenate changing assets into a media file.
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
          response.headers.get("content-range") ?? ""
        );
        const start = Number(range?.[1]),
          end = Number(range?.[2]),
          total = Number(range?.[3]);
        const tag: string | null = response.headers.get("etag");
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
          (offset > 0 && entityTag !== tag)
        ) {
          fail("invalid_range");
          return failure;
        }
        expectedBytes = total;
        if (offset === 0) entityTag = tag;
      } else {
        expectedBytes = reliableLength ? contentLength : null;
      }
      if (!fileStream) {
        phase = "file_open";
        fileStream = createWriteStream(destPath, { flags: "wx" });
        fileStream.once("open", () => {
          fileCreated = true;
        });
        fileStream.on("error", (error) => {
          fileError = error;
          fileErrorPhase = fileCreated
            ? phase === "file_finish"
              ? "file_finish"
              : "file_write"
            : "file_open";
          abortController.abort();
        });
        await new Promise<void>((resolve, reject) => {
          fileStream!.once("open", () => resolve());
          fileStream!.once("error", reject);
        });
      }
      let responseBytes = 0;

      while (true) {
        phase = "body_read";
        const { done, value } = await reader!.read();
        abortController.signal.throwIfAborted();
        resetStallTimer();

        if (done) {
          break;
        }
        receivedBytes += value.length;
        responseBytes += value.length;
        if (reliableLength && responseBytes > contentLength) {
          fail("length_overflow");
          return failure;
        }

        phase = "file_write";
        await new Promise<void>((resolve, reject) => {
          fileStream!.write(Buffer.from(value), (error) => (error ? reject(error) : resolve()));
        });
        downloadedBytes += value.length;

        // Calculate speed every second
        const now = Date.now();
        const timeDiff = now - lastSpeedCheck;
        if (timeDiff >= 1000) {
          const bytesDiff = downloadedBytes - lastSpeedBytes;
          currentSpeed = Math.round(bytesDiff / (timeDiff / 1000));
          lastSpeedCheck = now;
          lastSpeedBytes = downloadedBytes;
        }

        // Update progress (throttled to every 1%)
        if (expectedBytes && onProgress) {
          const percent = Math.floor((downloadedBytes / expectedBytes) * 100);
          if (percent > lastProgressUpdate) {
            lastProgressUpdate = percent;
            phase = "progress";
            // Pause the network inactivity timer while progress persistence runs
            // so a slow or transiently failing DB write never aborts an active HTTP transfer.
            clearTimeout(stallTimer);
            stallTimer = undefined;
            try {
              await onProgress(percent, downloadedBytes, expectedBytes, currentSpeed);
            } catch {
              // Progress persistence is best-effort; never fail the transfer.
            } finally {
              if (!abortController.signal.aborted) resetStallTimer();
            }
          }
        }
      }

      if (reliableLength && responseBytes !== contentLength) {
        fail("length_mismatch");
        return failure;
      }
      reader?.releaseLock();
      reader = undefined;
    } while (chunkSize && downloadedBytes < expectedBytes!);

    phase = "file_finish";
    completed = await new Promise<boolean>((resolve) => {
      let finished = false;
      const cancelFile = () => fileStream!.destroy();
      fileStream!.once("finish", () => {
        finished = true;
      });
      fileStream!.once("close", () => {
        abortController.signal.removeEventListener("abort", cancelFile);
        resolve(finished && !fileError && !abortController.signal.aborted);
      });
      abortController.signal.addEventListener("abort", cancelFile, { once: true });
      if (abortController.signal.aborted) cancelFile();
      else fileStream!.end();
    });
    if (!completed) fail("exception", fileError);
    return failure;
  } catch (error) {
    fail("exception", error);
    return failure;
  } finally {
    clearTimeout(stallTimer);
    parentSignal?.removeEventListener("abort", abort);
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (!completed) {
      abortController.abort();
      if (fileStream) {
        await new Promise<void>((resolve) => {
          if (fileStream!.closed) return resolve();
          fileStream!.once("close", resolve);
          fileStream!.destroy();
        });
        if (fileCreated) {
          await fs.unlink(destPath).catch((error: unknown) => {
            if (failure) failure.cleanupCode = safeTransferErrorCode(error);
          });
        }
      }
    }
  }
}
