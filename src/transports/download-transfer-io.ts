import * as fs from "fs/promises";
import { createWriteStream, type WriteStream } from "fs";
import {
  safeTransferErrorCode,
  type TransferFailure,
  type TransferPhase,
} from "@/lib/download-failure";
import { closeWriteStream, destroyWriteStream } from "./transfer-retry";
import { writeResumeSidecar, type ResumeValidator } from "./transfer-resume";

export interface TransferFileHandle {
  stream: WriteStream | undefined;
  fileCreated: boolean;
  fileError: unknown;
  fileErrorPhase: TransferPhase;
  phase: TransferPhase;
  open(flags: "wx" | "w" | "a", attemptAbort: AbortController): Promise<void>;
  writeChunk(chunk: Uint8Array): Promise<void>;
  closeForRetry(): Promise<void>;
  closeFinal(): Promise<boolean>;
  destroy(): Promise<void>;
}

/** Encapsulate staged file stream lifecycle and write-error phase attribution. */
export function createTransferFileHandle(destPath: string): TransferFileHandle {
  const handle: TransferFileHandle = {
    stream: undefined,
    fileCreated: false,
    fileError: undefined,
    fileErrorPhase: "file_open",
    phase: "request",
    async open(flags, attemptAbort) {
      handle.phase = "file_open";
      const stream = createWriteStream(destPath, { flags });
      handle.stream = stream;
      stream.once("open", () => {
        handle.fileCreated = true;
      });
      stream.on("error", (error) => {
        handle.fileError = error;
        handle.fileErrorPhase = handle.fileCreated
          ? handle.phase === "file_finish"
            ? "file_finish"
            : "file_write"
          : "file_open";
        attemptAbort.abort();
      });
      await new Promise<void>((resolve, reject) => {
        stream.once("open", () => resolve());
        stream.once("error", reject);
      });
    },
    async writeChunk(chunk) {
      handle.phase = "file_write";
      await new Promise<void>((resolve, reject) => {
        handle.stream!.write(Buffer.from(chunk), (err) => (err ? reject(err) : resolve()));
      });
    },
    async closeForRetry() {
      if (!handle.stream) return;
      const stream = handle.stream;
      handle.stream = undefined;
      await closeWriteStream(stream).catch(() => {});
    },
    async closeFinal() {
      handle.phase = "file_finish";
      const stream = handle.stream;
      handle.stream = undefined;
      return stream ? closeWriteStream(stream) : false;
    },
    async destroy() {
      if (!handle.stream) return;
      const stream = handle.stream;
      handle.stream = undefined;
      await destroyWriteStream(stream);
    },
  };
  return handle;
}

/** Finalize or remove partial transfer files and `.resume.json` according to preservation policy. */
export async function finalizeTransferFiles(params: {
  completed: boolean;
  preservePartial: boolean;
  markCompletedSidecar: boolean;
  lastValidator: ResumeValidator | null;
  destPath: string;
  sidecarPath: string;
  file: TransferFileHandle;
  failure: TransferFailure | null;
}): Promise<void> {
  if (params.completed) {
    if (params.markCompletedSidecar && params.lastValidator) {
      await writeResumeSidecar(params.sidecarPath, { ...params.lastValidator, completed: true });
    } else {
      await fs.unlink(params.sidecarPath).catch(() => {});
    }
    return;
  }

  if (params.preservePartial) {
    await params.file.closeForRetry();
    if (params.lastValidator) {
      await writeResumeSidecar(params.sidecarPath, params.lastValidator);
    }
    return;
  }

  await fs.unlink(params.sidecarPath).catch(() => {});
  await params.file.destroy();
  if (params.file.fileCreated) {
    await fs.unlink(params.destPath).catch((error: unknown) => {
      if (params.failure) params.failure.cleanupCode = safeTransferErrorCode(error);
    });
  }
}
