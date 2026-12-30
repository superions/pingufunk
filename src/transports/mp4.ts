import path from "node:path";
import { isStreamingUrl } from "@/lib/stream-url";
import { safeFileExtension } from "@/lib/download-paths";
import { downloadFile } from "./download-transfer";
import { paceDownloadBytes, registerActiveTransferSlot } from "@/lib/bandwidth-pacer";
import { SourceDownloadError, transferFailureMessage } from "@/lib/download-failure";
import type { SourceDownloadAdapter } from "@/types/provider";

/** Direct HTTP MP4 transport with an independent FIFO worker lane. */
export const mp4DownloadAdapter: SourceDownloadAdapter = {
  async transfer(source, context) {
    if (source.family !== "mp4" || isStreamingUrl(source.url))
      throw new SourceDownloadError("Wrong download source");
    context.signal.throwIfAborted();
    const extension = safeFileExtension(new URL(source.url).pathname);
    const outputPath = path.join(context.stagingDirectory, context.filename + extension);
    const slot = registerActiveTransferSlot("mp4");
    try {
      const failure = await downloadFile(
        source.url,
        outputPath,
        context.onProgress,
        context.signal,
        {
          pace: paceDownloadBytes,
          reserveDiskSpace: context.reserveDiskSpace,
          resumeExisting: Boolean(context.resumeAcrossRestarts),
          preservePartialOnRetryableFailure: Boolean(context.resumeAcrossRestarts),
        }
      );
      if (failure) throw new SourceDownloadError(transferFailureMessage(failure), failure);
      return { path: outputPath, extension };
    } finally {
      slot.release();
    }
  },
};
