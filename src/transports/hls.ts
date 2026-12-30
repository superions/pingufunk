import path from "node:path";
import { readBoundedProviderBytes } from "@/lib/bounded-provider-json";
import { assertNewOutputPath } from "@/lib/download-paths";
import {
  extractHlsPlaylistUris,
  parseHlsMasterManifest,
  type HlsMediaTrack,
} from "@/lib/hls-manifest";
import { inferMediaProxyScope, safeFetch, type ProxyScope } from "@/lib/http-transport";
import {
  assertSafePublicDownloadTarget,
  BlockedTargetError,
  isLoopbackTestHttpUrl,
} from "@/lib/ip-safety";
import {
  DEFAULT_LANGUAGE_POLICY,
  isGermanLanguageCode,
  readLanguagePolicy,
  type LanguagePolicy,
} from "@/lib/language-policy";
import { normalizeLanguageIso639_2 } from "@/lib/languages";
import { getStreamHeight, isSrfSyntheticUrnUrl, isStreamingUrl } from "@/lib/stream-url";
import { getSetting, isOriginalAudioEnabled } from "@/lib/settings";
import { SourceDownloadError } from "@/lib/download-failure";
import { getHlsSlotLimitKbps, registerActiveTransferSlot } from "@/lib/bandwidth-pacer";
import type { SourceDownloadAdapter } from "@/types/provider";
import type { SourceSubtitleTrack } from "@/types/source-media";
import { resolveSourceStream } from "@/sources/registry";
import { downloadHlsStream, type HlsAdditionalAudioTrack } from "./hls-downloader";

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
  "yt-dlp exceeded maximum 4-hour transfer duration",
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

function isAudioDescriptionTrack(track: HlsMediaTrack): boolean {
  return (
    track.describesVideo ||
    /\b(?:audiodeskription|audio\s*description|hoerfilm|hörfilm|bildbeschreibung|ad)\b/i.test(
      track.name
    )
  );
}

function isClearSpeechTrack(track: HlsMediaTrack): boolean {
  return track.enhancesSpeech || /\b(?:klare\s*sprache|clear\s*speech)\b/i.test(track.name);
}

/**
 * Choose a fallback separate audio playlist from a master HLS manifest while respecting
 * Pingufunk's language & AD policy (never blindly picking AD when excluded by policy).
 * Optionally boosts 5.1/surround (`CHANNELS >= 6`) when `preferSurroundAudio` is enabled.
 */
function selectPolicyAlignedMasterAudio(
  audioTracks: readonly HlsMediaTrack[],
  policy: LanguagePolicy,
  preferSurroundAudio = false
): { url: string; language?: string } | null {
  const candidates = audioTracks.filter((track): track is HlsMediaTrack & { uri: string } => {
    if (!track.uri) return false;
    if (!policy.includeAudioDescription && isAudioDescriptionTrack(track)) return false;
    if (!policy.includeClearSpeech && isClearSpeechTrack(track)) return false;
    return true;
  });
  if (candidates.length === 0) return null;

  const score = (track: HlsMediaTrack): number => {
    let value = 0;
    if (isGermanLanguageCode(track.language)) value += 100;
    if (!isAudioDescriptionTrack(track)) value += 40;
    if (!isClearSpeechTrack(track)) value += 10;
    if (preferSurroundAudio && track.channels && track.channels >= 6) value += 25;
    if (track.isDefault) value += 5;
    if (track.autoSelect) value += 2;
    return value;
  };

  const best = [...candidates].sort((a, b) => score(b) - score(a))[0];
  return {
    url: best.uri,
    ...(best.language ? { language: best.language } : {}),
  };
}

function collectAdditionalMasterAudioTracks(
  audioTracks: readonly HlsMediaTrack[],
  excludedUrls: ReadonlySet<string>
): HlsAdditionalAudioTrack[] {
  const extras: HlsAdditionalAudioTrack[] = [];
  const seen = new Set(excludedUrls);
  for (const track of audioTracks) {
    if (extras.length >= 3) break;
    if (!track.uri || seen.has(track.uri)) continue;
    const isAd = isAudioDescriptionTrack(track);
    const isClear = isClearSpeechTrack(track);
    const isOriginal = Boolean(track.language && !isGermanLanguageCode(track.language));
    if (!isAd && !isClear && !isOriginal) continue;
    seen.add(track.uri);
    extras.push({
      url: track.uri,
      language: track.language ?? "de",
      ...(track.name ? { title: track.name } : {}),
      kind: isAd ? "audio-description" : isClear ? "clear-speech" : "original",
    });
  }
  return extras;
}

interface PlaylistPreflightSummary {
  /** True when the primary playlist was fetched and confirmed to have NO separate audio track URIs. */
  muxedSingleStream: boolean;
  /** Audio tracks extracted from the primary master manifest (empty for media/muxed playlists). */
  masterAudioTracks: HlsMediaTrack[];
  /** Subtitle tracks extracted from the primary master manifest (`#EXT-X-MEDIA:TYPE=SUBTITLES`). */
  masterSubtitleTracks: SourceSubtitleTrack[];
}

/**
 * Inspect resolved HLS master and child media playlists before spawning `yt-dlp`, validating
 * every variant, media track, `#EXT-X-KEY`, `#EXT-X-MAP`, and segment URI against `ip-safety.ts`
 * so poisoned `.m3u8` playlists can never reach `file://` or internal/private/metadata targets.
 */
export async function validateHlsPlaylistTargets(
  playlistUrls: readonly string[],
  options: { signal?: AbortSignal; proxyScope?: ProxyScope } = {}
): Promise<PlaylistPreflightSummary> {
  const validatedOrigins = new Set<string>();
  const checkedPlaylists = new Set<string>();
  let primaryInspected = false;
  let primaryIsMuxed = false;
  let masterAudioTracks: HlsMediaTrack[] = [];
  let masterSubtitleTracks: SourceSubtitleTrack[] = [];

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

  const inspectOne = async (url: string, depth: number, isPrimary: boolean): Promise<void> => {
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

    if (isPrimary && depth === 0) {
      primaryInspected = true;
      if (!extracted.isMaster) {
        primaryIsMuxed = true;
      } else {
        try {
          const parsed = parseHlsMasterManifest(fetched.text, fetched.finalUrl);
          masterAudioTracks = parsed.audioTracks;
          masterSubtitleTracks = parsed.subtitleTracks
            .filter((track): track is HlsMediaTrack & { uri: string } => Boolean(track.uri))
            .map((track) => ({
              url: track.uri,
              language: normalizeLanguageIso639_2(track.language ?? "") ?? "deu",
              format: /\.m3u8$/i.test(new URL(track.uri).pathname)
                ? ("hls" as const)
                : ("vtt" as const),
              ...(track.describesMusicAndSound ? { hearingImpaired: true } : {}),
              ...(track.forced ? { forced: true } : {}),
              ...(track.name ? { label: track.name } : {}),
            }));
          primaryIsMuxed = !parsed.audioTracks.some((track) => Boolean(track.uri));
        } catch {
          primaryIsMuxed = false;
        }
      }
    }

    if (depth === 0 && extracted.childPlaylistUris.length > 0) {
      for (const childUrl of extracted.childPlaylistUris.slice(
        0,
        HLS_PREFLIGHT_MAX_CHILD_PLAYLISTS
      )) {
        await inspectOne(childUrl, 1, false);
      }
    }
  };

  for (let i = 0; i < playlistUrls.length; i++) {
    await inspectOne(playlistUrls[i], 0, i === 0);
  }

  return {
    muxedSingleStream: primaryInspected && primaryIsMuxed,
    masterAudioTracks,
    masterSubtitleTracks,
  };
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

    const proxyScope = inferMediaProxyScope(streamUrl) ?? inferMediaProxyScope(finalVideoUrl);

    // Phase 3 SSRF guard + manifest topology detection: inspect master & child playlists
    // before spawning yt-dlp so poisoned manifests fail closed and muxed streams avoid double downloads.
    const preflight = await validateHlsPlaylistTargets(playlistTargets, {
      signal: context.signal,
      proxyScope,
    });

    const [preferSurroundAudio, includeAdditionalAudioTracks] = await Promise.all([
      getSetting("download.preferSurroundAudio")
        .then((raw) => raw === "true")
        .catch(() => false),
      getSetting("download.includeAdditionalAudioTracks")
        .then((raw) => raw === "true")
        .catch(() => false),
    ]);

    let selectedAudio: { url: string; language?: string } | undefined = resolvedStream?.audioUrl
      ? {
          url: resolvedStream.audioUrl,
          ...(resolvedStream.language ? { language: resolvedStream.language } : {}),
        }
      : undefined;

    if (!selectedAudio && preflight.masterAudioTracks.length > 0) {
      const policy = await getSetting("matching.languagePolicy")
        .then((raw) => readLanguagePolicy(raw))
        .catch(() => DEFAULT_LANGUAGE_POLICY);
      const picked = selectPolicyAlignedMasterAudio(
        preflight.masterAudioTracks,
        policy,
        preferSurroundAudio
      );
      if (picked) {
        await assertResolvedHttpTarget(picked.url);
        selectedAudio = picked;
      }
    }

    let additionalAudioTracks: HlsAdditionalAudioTrack[] | undefined;
    if (container === "mkv" && includeAdditionalAudioTracks) {
      const excluded = new Set<string>([
        ...(selectedAudio ? [selectedAudio.url] : []),
        ...(includeOriginalAudio && resolvedStream?.secondaryAudio?.url
          ? [resolvedStream.secondaryAudio.url]
          : []),
      ]);
      const candidates: HlsAdditionalAudioTrack[] = [
        ...(resolvedStream?.additionalAudioTracks ?? []).filter(
          (track) => !excluded.has(track.url)
        ),
        ...collectAdditionalMasterAudioTracks(preflight.masterAudioTracks, excluded),
      ].slice(0, 3);
      for (const candidate of candidates) {
        await assertResolvedHttpTarget(candidate.url);
      }
      if (candidates.length > 0) additionalAudioTracks = candidates;
    }

    const slot = registerActiveTransferSlot("hls");
    try {
      const resolveLimitRateKbps = async () =>
        (await getHlsSlotLimitKbps(new Date(), slot).catch(() => null)) ?? undefined;
      const limitRateKbps = await resolveLimitRateKbps();
      const result = await downloadHlsStream(
        finalVideoUrl,
        outputPath,
        context.onProgress,
        container,
        maxHeight,
        context.signal,
        selectedAudio,
        includeOriginalAudio ? resolvedStream?.secondaryAudio : undefined,
        context.mkvMetadata,
        limitRateKbps,
        proxyScope,
        {
          muxedSingleStream: !selectedAudio && preflight.muxedSingleStream,
          onMuxStart: context.onPhaseChange
            ? () => context.onPhaseChange!("converting")
            : undefined,
          resolveLimitRateKbps,
          ...(additionalAudioTracks ? { additionalAudioTracks } : {}),
        }
      );
      if (!result.success) throw new SourceDownloadError(streamFailure(result.error));
      const freshSubtitles: SourceSubtitleTrack[] = [];
      const seenSubUrls = new Set<string>();
      for (const track of [
        ...(resolvedStream?.subtitleTracks ?? []),
        ...preflight.masterSubtitleTracks,
      ]) {
        if (!track.url || seenSubUrls.has(track.url)) continue;
        seenSubUrls.add(track.url);
        freshSubtitles.push(track);
      }
      return {
        path: result.outputPath || outputPath,
        extension,
        ...(freshSubtitles.length > 0 ? { subtitleTracks: freshSubtitles } : {}),
      };
    } finally {
      slot.release();
    }
  },
};
