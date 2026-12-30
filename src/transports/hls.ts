import path from "node:path";
import { readBoundedProviderBytes } from "@/lib/bounded-provider-json";
import { assertNewOutputPath } from "@/lib/download-paths";
import { extractHlsPlaylistUris } from "@/lib/hls-manifest";
import { inferMediaProxyScope, safeFetch, type ProxyScope } from "@/lib/http-transport";
import {
  assertSafePublicDownloadTarget,
  BlockedTargetError,
  isLoopbackTestHttpUrl,
} from "@/lib/ip-safety";
import { getStreamHeight, isSrfSyntheticUrnUrl, isStreamingUrl } from "@/lib/stream-url";
import { isOriginalAudioEnabled } from "@/lib/settings";
import { SourceDownloadError } from "@/lib/download-failure";
import { getHlsSlotLimitKbps } from "@/lib/bandwidth-pacer";
import type { SourceDownloadAdapter } from "@/types/provider";
import { resolveSourceStream } from "@/sources/registry";
import { downloadHlsStream } from "./hls-downloader";

const HTTP_URL_SCHEME = /^https?:/i;
const HLS_PREFLIGHT_TIMEOUT_MS = 5_000;
const HLS_PREFLIGHT_MAX_BYTES = 1024 * 1024;
const HLS_PREFLIGHT_MAX_REDIRECTS = 3;
const HLS_PREFLIGHT_MAX_CHILD_PLAYLISTS = 12;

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

async function assertResolvedHttpTarget(url: string): Promise<void> {
  if (!HTTP_URL_SCHEME.test(url)) {
    throw new SourceDownloadError("Blocked download target");
  }
  try {
    await assertSafePublicDownloadTarget(url);
  } catch {
    throw new SourceDownloadError("Blocked download target");
  }
}

async function fetchValidatedPlaylistText(
  initialUrl: string,
  options: { signal?: AbortSignal; proxyScope?: ProxyScope }
): Promise<{ finalUrl: string; text: string } | null> {
  let currentUrl = initialUrl;
  const deadlineAt = Date.now() + HLS_PREFLIGHT_TIMEOUT_MS;

  for (let hop = 0; hop <= HLS_PREFLIGHT_MAX_REDIRECTS; hop++) {
    await assertResolvedHttpTarget(currentUrl);
    const remainingMs = Math.max(1, deadlineAt - Date.now());
    const hopSignal = AbortSignal.any([
      ...(options.signal ? [options.signal] : []),
      AbortSignal.timeout(remainingMs),
    ]);
    let response: Response;
    try {
      response = await safeFetch(
        currentUrl,
        { redirect: "manual", signal: hopSignal },
        { networkPolicy: "public", proxyScope: options.proxyScope }
      );
    } catch (error) {
      if (error instanceof BlockedTargetError) {
        throw new SourceDownloadError("Blocked download target");
      }
      throw error;
    }

    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (!location || hop === HLS_PREFLIGHT_MAX_REDIRECTS) {
        throw new SourceDownloadError("Blocked download target");
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new SourceDownloadError("Blocked download target");
      }
      currentUrl = nextUrl;
      continue;
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return null;
    }

    const bytes = await readBoundedProviderBytes(
      response,
      deadlineAt,
      HLS_PREFLIGHT_MAX_BYTES,
      hopSignal
    );
    return { finalUrl: currentUrl, text: bytes.toString("utf8") };
  }

  throw new SourceDownloadError("Blocked download target");
}

/**
 * Inspect resolved HLS master and child media playlists before spawning `yt-dlp`, validating
 * every variant, media track, `#EXT-X-KEY`, `#EXT-X-MAP`, and segment URI against `ip-safety.ts`
 * so poisoned `.m3u8` playlists can never reach `file://` or internal/private/metadata targets.
 */
export async function validateHlsPlaylistTargets(
  playlistUrls: readonly string[],
  options: { signal?: AbortSignal; proxyScope?: ProxyScope } = {}
): Promise<void> {
  const validatedOrigins = new Set<string>();
  const checkedPlaylists = new Set<string>();

  const assertHostOnce = async (uri: string): Promise<void> => {
    let originKey: string;
    try {
      const parsed = new URL(uri);
      originKey = `${parsed.protocol}//${parsed.host}`;
    } catch {
      throw new SourceDownloadError("Blocked download target");
    }
    if (validatedOrigins.has(originKey)) return;
    await assertResolvedHttpTarget(uri);
    validatedOrigins.add(originKey);
  };

  const inspectOne = async (url: string, depth: number): Promise<void> => {
    if (checkedPlaylists.has(url)) return;
    checkedPlaylists.add(url);

    let fetched: { finalUrl: string; text: string } | null;
    try {
      fetched = await fetchValidatedPlaylistText(url, options);
    } catch (error) {
      if (error instanceof SourceDownloadError) throw error;
      // Non-SSRF transient probe errors fall through so yt-dlp reports standard transfer failure.
      return;
    }
    if (!fetched) return;
    const normalizedText = fetched.text.startsWith("\uFEFF") ? fetched.text.slice(1) : fetched.text;
    if (!normalizedText.trimStart().startsWith("#EXTM3U")) return;

    let allowLoopbackTest = false;
    try {
      allowLoopbackTest = isLoopbackTestHttpUrl(new URL(fetched.finalUrl));
    } catch {
      allowLoopbackTest = false;
    }

    let extracted: ReturnType<typeof extractHlsPlaylistUris>;
    try {
      extracted = extractHlsPlaylistUris(fetched.text, fetched.finalUrl, { allowLoopbackTest });
    } catch {
      throw new SourceDownloadError("Blocked download target");
    }

    for (const uri of extracted.uris) {
      await assertHostOnce(uri);
    }

    if (depth === 0 && extracted.childPlaylistUris.length > 0) {
      for (const childUrl of extracted.childPlaylistUris.slice(
        0,
        HLS_PREFLIGHT_MAX_CHILD_PLAYLISTS
      )) {
        await inspectOne(childUrl, 1);
      }
    }
  };

  for (const playlistUrl of playlistUrls) {
    await inspectOne(playlistUrl, 0);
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

    // Phase 1 SSRF guard: validate every HTTP(S) target before resolveSourceStream runs.
    // Only synthetic srgssr:urn:srf:video:... references defer network target checks to Phase 2.
    if (HTTP_URL_SCHEME.test(streamUrl)) {
      await assertResolvedHttpTarget(streamUrl);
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
    const includeOriginalAudio =
      container === "mkv" &&
      !resolvedStream?.originalVersion &&
      Boolean(resolvedStream?.secondaryAudio) &&
      (await isOriginalAudioEnabled());

    // Phase 2 SSRF guard: every resolved stream URL must be a public HTTP(S) target;
    // unresolved synthetic srgssr:/urn: references fail closed here.
    const playlistTargets: string[] = [finalVideoUrl];
    await assertResolvedHttpTarget(finalVideoUrl);
    if (resolvedStream?.audioUrl) {
      await assertResolvedHttpTarget(resolvedStream.audioUrl);
      playlistTargets.push(resolvedStream.audioUrl);
    }
    if (includeOriginalAudio && resolvedStream?.secondaryAudio?.url) {
      await assertResolvedHttpTarget(resolvedStream.secondaryAudio.url);
      playlistTargets.push(resolvedStream.secondaryAudio.url);
    }

    const limitRateKbps = (await getHlsSlotLimitKbps().catch(() => null)) ?? undefined;
    const proxyScope = inferMediaProxyScope(streamUrl) ?? inferMediaProxyScope(finalVideoUrl);

    // Phase 3 SSRF guard: inspect master & child playlists (variants, keys, maps, segments)
    // before spawning yt-dlp so poisoned manifests cannot reach internal hosts or file:// URIs.
    await validateHlsPlaylistTargets(playlistTargets, {
      signal: context.signal,
      proxyScope,
    });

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
      ...(proxyScope ? ([proxyScope] as const) : [])
    );
    if (!result.success) throw new SourceDownloadError(streamFailure(result.error));
    return { path: result.outputPath || outputPath, extension };
  },
};
