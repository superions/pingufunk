import path from "node:path";
import { assertNewOutputPath } from "@/lib/download-paths";
import { assertSafePublicDownloadTarget } from "@/lib/ip-safety";
import { getStreamHeight, srfUrnFromUrl, isStreamingUrl } from "@/lib/stream-url";
import { isOriginalAudioEnabled } from "@/lib/settings";
import { SourceDownloadError } from "@/server/download-failure";
import { getHlsSlotLimitKbps } from "@/server/bandwidth-pacer";
import type { SourceDownloadAdapter } from "@/types/provider";
import { resolveSourceStream } from "@/sources/registry";
import { downloadHlsStream } from "./hls-downloader";

const streamErrors = new Set([
  "Stream download interrupted",
  "yt-dlp not available",
  "FFmpeg not available for stream remuxing",
  "yt-dlp timed out after 10 minutes without output",
  "Failed to persist download progress",
  "Output file not found after download",
  "yt-dlp process failed",
  "FFmpeg not available",
  "Mux interrupted",
  "FFmpeg process failed",
  "Stream download failed",
]);

function streamFailure(value: string | undefined): string {
  return value &&
    (streamErrors.has(value) || /^(?:yt-dlp|FFmpeg) exited with code (?:null|-?\d+)$/.test(value))
    ? value
    : "HLS download failed";
}

/** HLS streaming transport owning playlist resolution and local FFmpeg muxing. */
export const hlsDownloadAdapter: SourceDownloadAdapter = {
  async transfer(source, context) {
    if (source.family !== "hls" || !isStreamingUrl(source.url))
      throw new SourceDownloadError("Wrong download source");
    context.signal.throwIfAborted();
    const urn = srfUrnFromUrl(source.url);
    const maxHeight = getStreamHeight(source.url);
    const streamUrl = urn
      ? urn.replace(/^urn:/, "srgssr:")
      : maxHeight
        ? source.url.split("#")[0]
        : source.url;
    if (!urn) {
      try {
        await assertSafePublicDownloadTarget(streamUrl);
      } catch {
        throw new SourceDownloadError("Blocked download target");
      }
    }
    const container = await context.getContainer();
    const extension = `.${container}`;
    const outputPath = path.join(context.stagingDirectory, context.filename + extension);
    await assertNewOutputPath(outputPath);
    const resolvedStream = await resolveSourceStream(streamUrl, {
      signal: context.signal,
      maxHeight,
    });
    const finalVideoUrl = resolvedStream?.videoUrl ?? streamUrl;
    const includeOriginalAudio =
      container === "mkv" &&
      !resolvedStream?.originalVersion &&
      Boolean(resolvedStream?.secondaryAudio) &&
      (await isOriginalAudioEnabled());
    try {
      await assertSafePublicDownloadTarget(finalVideoUrl);
      if (resolvedStream?.audioUrl) {
        await assertSafePublicDownloadTarget(resolvedStream.audioUrl);
      }
      if (includeOriginalAudio && resolvedStream?.secondaryAudio?.url) {
        await assertSafePublicDownloadTarget(resolvedStream.secondaryAudio.url);
      }
    } catch {
      throw new SourceDownloadError("Blocked download target");
    }
    const limitRateKbps = (await getHlsSlotLimitKbps().catch(() => null)) ?? undefined;
    const result = await downloadHlsStream(
      finalVideoUrl,
      outputPath,
      context.onProgress,
      container,
      maxHeight,
      context.signal,
      resolvedStream?.audioUrl
        ? {
            url: resolvedStream.audioUrl,
            ...(resolvedStream.language ? { language: resolvedStream.language } : {}),
          }
        : undefined,
      includeOriginalAudio ? resolvedStream?.secondaryAudio : undefined,
      context.mkvMetadata,
      limitRateKbps
    );
    if (!result.success) throw new SourceDownloadError(streamFailure(result.error));
    return { path: result.outputPath || outputPath, extension };
  },
};
