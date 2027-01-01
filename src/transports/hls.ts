import path from "node:path";
import { assertNewOutputPath } from "@/lib/download-paths";
import { assertSafePublicDownloadTarget, isSafeDownloadUrl } from "@/lib/ip-safety";
import { getStreamHeight, isSrfSyntheticUrnUrl, isStreamingUrl } from "@/lib/stream-url";
import { isOriginalAudioEnabled } from "@/lib/settings";
import { SourceDownloadError } from "@/lib/download-failure";
import { getHlsSlotLimitKbps } from "@/lib/bandwidth-pacer";
import { inferProxyScopeForUrl, proxyScopeForSourceModule } from "@/lib/proxy-routing";
import { getYtdlpProxyUrl } from "@/lib/ytdlp-binary";
import type { SourceDownloadAdapter } from "@/types/provider";
import { resolveSourceStream } from "@/sources/registry";
import { downloadHlsStream } from "./hls-downloader";
import { assertSafeHlsPlaylistTree } from "./hls-playlist-guard";

const HTTP_URL_SCHEME = /^https?:/i;

const streamErrors = new Set([
  "Stream download interrupted",
  "yt-dlp not available",
  "FFmpeg not available for stream remuxing",
  "yt-dlp timed out after 10 minutes without output",
  "yt-dlp exceeded maximum 4-hour transfer duration",
  "Insufficient disk space",
  "Unable to verify free disk space",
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

async function assertResolvedHttpTarget(url: string, proxyUrl: string | null): Promise<void> {
  if (!HTTP_URL_SCHEME.test(url)) {
    throw new SourceDownloadError("Blocked download target");
  }
  if (proxyUrl) {
    // When a streaming proxy is active, enforce full syntactic URL/IP/credential SSRF guards
    // without performing local DNS lookups (avoids DNS leaks and supports proxy-only egress).
    if (!isSafeDownloadUrl(url)) {
      throw new SourceDownloadError("Blocked download target");
    }
    return;
  }
  try {
    await assertSafePublicDownloadTarget(url);
  } catch {
    throw new SourceDownloadError("Blocked download target");
  }
}

/** HLS streaming transport owning playlist resolution and local FFmpeg muxing. */
export const hlsDownloadAdapter: SourceDownloadAdapter = {
  async transfer(source, context) {
    if (source.family !== "hls" || !isStreamingUrl(source.url))
      throw new SourceDownloadError("Wrong download source");
    context.signal.throwIfAborted();
    const maxHeight = getStreamHeight(source.url);
    const streamUrl = maxHeight ? source.url.split("#")[0] : source.url;

    const initialScope = inferProxyScopeForUrl(streamUrl);
    let proxyUrl = await getYtdlpProxyUrl(initialScope, streamUrl);

    // Phase 1 SSRF guard: validate every HTTP(S) target before resolveSourceStream runs.
    // Only synthetic srgssr:urn:srf:video:... references defer network target checks to Phase 2.
    if (HTTP_URL_SCHEME.test(streamUrl)) {
      await assertResolvedHttpTarget(streamUrl, proxyUrl);
    } else if (!isSrfSyntheticUrnUrl(streamUrl)) {
      throw new SourceDownloadError("Blocked download target");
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
    const finalScope =
      proxyScopeForSourceModule(resolvedStream?.sourceModule) ??
      (initialScope !== "default" ? initialScope : inferProxyScopeForUrl(finalVideoUrl));
    if (finalScope !== initialScope) {
      proxyUrl = await getYtdlpProxyUrl(finalScope, finalVideoUrl);
    }
    const includeOriginalAudio =
      container === "mkv" &&
      !resolvedStream?.originalVersion &&
      Boolean(resolvedStream?.secondaryAudio) &&
      (await isOriginalAudioEnabled());

    // Phase 2 SSRF guard: every resolved stream URL must be a public HTTP(S) target;
    // unresolved synthetic srgssr:/urn: references fail closed here.
    await assertResolvedHttpTarget(finalVideoUrl, proxyUrl);
    if (resolvedStream?.audioUrl) {
      await assertResolvedHttpTarget(resolvedStream.audioUrl, proxyUrl);
    }
    if (includeOriginalAudio && resolvedStream?.secondaryAudio?.url) {
      await assertResolvedHttpTarget(resolvedStream.secondaryAudio.url, proxyUrl);
    }

    // Phase 2b fail-closed playlist SSRF guard: inspect master/child manifests, segments,
    // EXT-X-KEY, EXT-X-MAP, and LL-HLS URIs before spawning yt-dlp. When a streaming proxy is
    // configured, route manifest inspection through that proxy (never leaking client IP or bypassing guard).
    const guardOptions = proxyUrl ? { proxyUrl } : undefined;
    await assertSafeHlsPlaylistTree(finalVideoUrl, context.signal, guardOptions);
    if (resolvedStream?.audioUrl) {
      await assertSafeHlsPlaylistTree(resolvedStream.audioUrl, context.signal, guardOptions);
    }
    if (includeOriginalAudio && resolvedStream?.secondaryAudio?.url) {
      await assertSafeHlsPlaylistTree(
        resolvedStream.secondaryAudio.url,
        context.signal,
        guardOptions
      );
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
      limitRateKbps,
      context.reserveDiskSpace,
      proxyUrl
    );
    if (!result.success) throw new SourceDownloadError(streamFailure(result.error));
    return {
      path: result.outputPath || outputPath,
      extension,
      ...(resolvedStream?.subtitleTracks?.length
        ? { subtitleTracks: resolvedStream.subtitleTracks }
        : {}),
    };
  },
};
