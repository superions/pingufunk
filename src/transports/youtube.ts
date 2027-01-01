import path from "node:path";
import * as fs from "node:fs/promises";
import { resolveYoutubeMedia } from "@/sources/registry";
import { youtubeSourceReferenceSchema } from "@/lib/youtube-source";
import { assertNewOutputPath } from "@/lib/download-paths";
import { SourceDownloadError, transferFailureMessage } from "@/lib/download-failure";
import { downloadFile } from "./download-transfer";
import { paceDownloadBytes } from "@/lib/bandwidth-pacer";
import { resolveStreamingProxyUrl } from "@/lib/proxy-routing";
import type { SourceDownloadAdapter } from "@/types/provider";

/** YouTube dual-stream transport and local FFmpeg mux. */
export const youtubeDownloadAdapter: SourceDownloadAdapter = {
  async transfer(value, context) {
    const source = youtubeSourceReferenceSchema.parse(value);
    context.signal.throwIfAborted();
    const { getFfmpegPath, mergeVideoAudio } = await import("./ffmpeg");
    await fs.access(getFfmpegPath());
    const resolved = await resolveYoutubeMedia(source, context.signal, source.selection);
    const proxyUrl = await resolveStreamingProxyUrl("youtube");
    let reservedBytes = 0;
    if (resolved.size > 0 && context.reserveDiskSpace) {
      await context.reserveDiskSpace(resolved.size);
      reservedBytes = resolved.size;
    }
    // VP9/AV1/Opus streams cannot be stream-copied conformantly into MP4; force lossless MKV.
    const requiresMkv =
      resolved.selection.vcodec === "vp9" ||
      resolved.selection.vcodec === "av1" ||
      resolved.selection.acodec === "opus";
    const extension = "." + (requiresMkv ? "mkv" : await context.getContainer());
    const video = path.join(context.stagingDirectory, context.filename + ".video");
    const audio = path.join(context.stagingDirectory, context.filename + ".audio");
    const output = path.join(context.stagingDirectory, context.filename + extension);
    for (const file of [video, audio, output]) await assertNewOutputPath(file);
    let completedBytes = 0;
    for (const [index, url, file] of [
      [0, resolved.videoUrl, video],
      [1, resolved.audioUrl, audio],
    ] as const) {
      const failure = await downloadFile(
        url,
        file,
        async (progress, bytes, total, speed) =>
          context.onProgress(
            Math.min(99, index * 50 + progress / 2),
            completedBytes + bytes,
            Math.max(completedBytes + bytes, resolved.size, completedBytes + total),
            speed
          ),
        context.signal,
        {
          chunkSize: 10 * 1024 * 1024,
          pace: paceDownloadBytes,
          ...(proxyUrl ? { proxyUrl } : {}),
          ...(context.reserveDiskSpace
            ? {
                onContentLength: async (streamRemainingBytes: number) => {
                  // Stream 0 checks against upfront estimate; Stream 1 reserves only its own
                  // remaining bytes because Stream 0 is already on disk in statfs.bavail.
                  if (index === 0) {
                    if (streamRemainingBytes > reservedBytes) {
                      await context.reserveDiskSpace!(streamRemainingBytes);
                      reservedBytes = streamRemainingBytes;
                    }
                  } else {
                    await context.reserveDiskSpace!(streamRemainingBytes);
                    reservedBytes = streamRemainingBytes;
                  }
                },
              }
            : {}),
        }
      );
      if (failure) throw new SourceDownloadError(transferFailureMessage(failure), failure);
      completedBytes += (await fs.stat(/*turbopackIgnore: true*/ file)).size;
    }
    const mkvMetadata = context.mkvMetadata
      ? { broadcaster: "YouTube", ...context.mkvMetadata }
      : { title: context.filename, broadcaster: "YouTube" };
    const mux = await mergeVideoAudio(
      video,
      audio,
      output,
      context.signal,
      false,
      resolved.selection.language,
      undefined,
      mkvMetadata
    );
    if (!mux.success) {
      await fs.unlink(output).catch(() => {});
      throw new SourceDownloadError("YouTube media mux failed");
    }
    await fs.unlink(video);
    await fs.unlink(audio);
    return {
      path: output,
      extension,
      ...(resolved.subtitleTracks?.length ? { subtitleTracks: resolved.subtitleTracks } : {}),
    };
  },
};
