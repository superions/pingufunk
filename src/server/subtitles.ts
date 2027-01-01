import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getCatalogueStore } from "@/catalogue/store";
import { readBoundedProviderBytes } from "@/lib/bounded-provider-json";
import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import {
  assertPublicHostnameResolves,
  isLoopbackTestHttpUrl,
  isPrivateOrLoopbackHostname,
} from "@/lib/ip-safety";
import { normalizeLanguageIso639_2 } from "@/lib/languages";
import { describeError, logger } from "@/lib/logger";
import { resolveStreamingProxyUrl } from "@/lib/proxy-routing";
import {
  convertHlsWebVttSegmentsToSrt,
  convertSubtitleToSrt,
  MAX_SUBTITLE_BYTES,
} from "@/lib/subtitle-convert";
import { getStoredEnrichment } from "@/sources/enrichment-store";
import {
  inferDirectSubtitleFormat,
  type SourceSubtitleFormat,
  type SourceSubtitleTrack,
} from "@/sources/types";
import type { DownloadSubtitleCandidate, StagedSubtitleTrack } from "@/types/provider";

export type { StagedSubtitleTrack };

const MAX_SUBTITLE_TRACKS = 6;
const SUBTITLE_TIMEOUT_MS = 15_000;
const HLS_SUBTITLE_OVERALL_TIMEOUT_MS = 90_000;
const MAX_HLS_SUBTITLE_SEGMENTS = 2_500;
const HLS_SUBTITLE_SEGMENT_CONCURRENCY = 4;

function isSafeSubtitleUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    const loopbackTest = isLoopbackTestHttpUrl(url);
    if (url.protocol !== "https:" && !loopbackTest) return false;
    if (!loopbackTest && isPrivateOrLoopbackHostname(url.hostname)) return false;
    return !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

function isHlsSubtitleTrack(candidate: SourceSubtitleTrack): boolean {
  if (candidate.format === "hls") return true;
  try {
    return /\.m3u8$/i.test(new URL(candidate.url).pathname);
  } catch {
    return false;
  }
}

function parseStoredSubtitleTracks(extraJson: string | null): SourceSubtitleTrack[] {
  if (!extraJson) return [];
  try {
    const parsed = JSON.parse(extraJson) as { subtitleTracks?: unknown };
    if (!Array.isArray(parsed.subtitleTracks)) return [];
    const output: SourceSubtitleTrack[] = [];
    for (const entry of parsed.subtitleTracks) {
      if (!entry || typeof entry !== "object") continue;
      const candidate = entry as Record<string, unknown>;
      if (typeof candidate.url !== "string" || !isSafeSubtitleUrl(candidate.url)) continue;
      const lang =
        typeof candidate.language === "string"
          ? (normalizeLanguageIso639_2(candidate.language) ?? "deu")
          : "deu";
      const format: SourceSubtitleFormat =
        candidate.format === "vtt" ||
        candidate.format === "ttml" ||
        candidate.format === "xml" ||
        candidate.format === "srt" ||
        candidate.format === "hls"
          ? candidate.format
          : /\.m3u8$/i.test(new URL(candidate.url).pathname)
            ? "hls"
            : "xml";
      output.push({
        url: candidate.url,
        language: lang,
        format,
        ...(candidate.hearingImpaired === true ? { hearingImpaired: true } : {}),
        ...(candidate.forced === true ? { forced: true } : {}),
        ...(typeof candidate.label === "string" && candidate.label.trim()
          ? { label: candidate.label.trim() }
          : {}),
      });
    }
    return output;
  } catch {
    return [];
  }
}

function subtitleTrackSemanticKey(track: {
  language: string;
  hearingImpaired?: boolean;
  forced?: boolean;
}): string {
  return `${normalizeLanguageIso639_2(track.language) ?? "deu"}:${Boolean(track.hearingImpaired)}:${Boolean(track.forced)}`;
}

/**
 * Resolve subtitle candidates at download time: fresh transport-resolved tracks first (e.g. YouTube),
 * then local `SourceEnrichment`, with fallback to `CatalogueStore.urlSubtitle` — zero token bloat.
 */
async function resolveSubtitleCandidates(
  downloadUrl: string,
  prefetchedCatalogueSubtitleUrl?: string | null,
  directTracks?: readonly DownloadSubtitleCandidate[]
): Promise<SourceSubtitleTrack[]> {
  const candidates: SourceSubtitleTrack[] = [];
  const seenUrls = new Set<string>();
  const seenSemanticKeys = new Set<string>();

  if (directTracks && directTracks.length > 0) {
    for (const track of directTracks) {
      if (!isSafeSubtitleUrl(track.url) || seenUrls.has(track.url)) continue;
      const lang = normalizeLanguageIso639_2(track.language) ?? "deu";
      const semanticKey = subtitleTrackSemanticKey({ ...track, language: lang });
      if (seenSemanticKeys.has(semanticKey)) continue;
      seenUrls.add(track.url);
      seenSemanticKeys.add(semanticKey);
      candidates.push({
        url: track.url,
        language: lang,
        format: track.format,
        ...(track.hearingImpaired ? { hearingImpaired: true } : {}),
        ...(track.forced ? { forced: true } : {}),
        ...(track.label?.trim() ? { label: track.label.trim() } : {}),
      });
      if (candidates.length >= MAX_SUBTITLE_TRACKS) return candidates;
    }
  }

  const stored = await getStoredEnrichment(downloadUrl);
  if (stored?.extraJson) {
    for (const track of parseStoredSubtitleTracks(stored.extraJson)) {
      const semanticKey = subtitleTrackSemanticKey(track);
      if (seenUrls.has(track.url) || seenSemanticKeys.has(semanticKey)) continue;
      seenUrls.add(track.url);
      seenSemanticKeys.add(semanticKey);
      candidates.push(track);
      if (candidates.length >= MAX_SUBTITLE_TRACKS) return candidates;
    }
  }

  try {
    const catalogueSubtitle =
      prefetchedCatalogueSubtitleUrl !== undefined
        ? prefetchedCatalogueSubtitleUrl
        : await getCatalogueStore().findSubtitleUrlByVideoUrl(downloadUrl);
    if (
      catalogueSubtitle &&
      isSafeSubtitleUrl(catalogueSubtitle) &&
      !seenUrls.has(catalogueSubtitle) &&
      !seenSemanticKeys.has(subtitleTrackSemanticKey({ language: "deu" }))
    ) {
      candidates.push({
        url: catalogueSubtitle,
        language: "deu",
        format: /\.m3u8$/i.test(new URL(catalogueSubtitle).pathname)
          ? "hls"
          : inferDirectSubtitleFormat(catalogueSubtitle),
      });
    }
  } catch {
    /* Catalogue lookup is an optional fallback; never block download completion. */
  }

  return candidates.slice(0, MAX_SUBTITLE_TRACKS);
}

/**
 * Fetch an HLS WebVTT subtitle media playlist (`.m3u8`) and assemble its segments into one SRT.
 * Validates playlist and every segment URL fail-closed against SSRF, rejects encrypted playlists,
 * and enforces strict segment-count and cumulative byte caps.
 */
async function fetchHlsSubtitleSrt(
  playlistUrl: string,
  signal: AbortSignal,
  proxyUrl: string | null
): Promise<string> {
  if (!proxyUrl) await assertPublicHostnameResolves(playlistUrl);
  const playlistDeadline = Date.now() + SUBTITLE_TIMEOUT_MS;
  const playlistRes = await fetchWithRetry(
    playlistUrl,
    {
      redirect: "error",
      headers: {
        Accept: "application/vnd.apple.mpegurl,application/x-mpegURL,text/plain,*/*;q=0.1",
      },
      signal,
    },
    { deadlineAt: playlistDeadline, maxRetries: 0, proxyUrl }
  );
  if (!playlistRes.ok) {
    void playlistRes.body?.cancel().catch(() => {});
    throw new Error(`HLS subtitle playlist HTTP ${playlistRes.status}`);
  }
  const playlistBytes = await readBoundedProviderBytes(
    playlistRes,
    playlistDeadline,
    1024 * 1024,
    signal
  );
  const playlistText = new TextDecoder("utf-8", { fatal: false }).decode(playlistBytes);
  const lines = playlistText.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  if (lines[0]?.trim() !== "#EXTM3U") {
    throw new Error("Invalid HLS subtitle playlist");
  }

  const segmentUrls: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-STREAM-INF:") || line.startsWith("#EXT-X-MEDIA:")) {
      throw new Error("Expected HLS subtitle media playlist, got master playlist");
    }
    if (line.startsWith("#EXT-X-KEY:") && !/METHOD=NONE(?:,|$)/i.test(line)) {
      throw new Error("Encrypted HLS subtitle playlists are unsupported");
    }
    if (line.startsWith("#")) continue;
    const resolved = new URL(line, playlistUrl);
    resolved.hash = "";
    const href = resolved.toString();
    if (!isSafeSubtitleUrl(href)) {
      throw new Error("Blocked HLS subtitle segment URL");
    }
    segmentUrls.push(href);
    if (segmentUrls.length > MAX_HLS_SUBTITLE_SEGMENTS) {
      throw new Error("HLS subtitle playlist exceeds maximum segment limit");
    }
  }
  if (segmentUrls.length === 0) {
    throw new Error("HLS subtitle playlist contains no segments");
  }

  const validatedHosts = new Set<string>();
  const overallDeadline = Date.now() + HLS_SUBTITLE_OVERALL_TIMEOUT_MS;
  const segmentPayloads: Array<Uint8Array | undefined> = Array.from({ length: segmentUrls.length });
  let totalBytes = 0;
  let cursor = 0;

  const localAbort = new AbortController();
  const workerSignal = AbortSignal.any([signal, localAbort.signal]);

  const worker = async () => {
    while (cursor < segmentUrls.length) {
      workerSignal.throwIfAborted();
      const index = cursor++;
      const segUrl = segmentUrls[index];
      const host = new URL(segUrl).hostname.toLowerCase();
      if (!proxyUrl && !validatedHosts.has(host)) {
        await assertPublicHostnameResolves(segUrl);
        validatedHosts.add(host);
      }
      const segRes = await fetchWithRetry(
        segUrl,
        {
          redirect: "error",
          headers: { Accept: "text/vtt,text/plain,*/*;q=0.1" },
          signal: workerSignal,
        },
        { deadlineAt: overallDeadline, maxRetries: 0, proxyUrl }
      );
      if (!segRes.ok) {
        void segRes.body?.cancel().catch(() => {});
        throw new Error(`HLS subtitle segment HTTP ${segRes.status}`);
      }
      const remainingCap = MAX_SUBTITLE_BYTES - totalBytes;
      if (remainingCap <= 0) {
        void segRes.body?.cancel().catch(() => {});
        throw new Error("HLS subtitle payload exceeds maximum size");
      }
      const bytes = await readBoundedProviderBytes(
        segRes,
        overallDeadline,
        remainingCap,
        workerSignal
      );
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_SUBTITLE_BYTES) {
        throw new Error("HLS subtitle payload exceeds maximum size");
      }
      segmentPayloads[index] = bytes;
    }
  };

  const workers = Math.min(HLS_SUBTITLE_SEGMENT_CONCURRENCY, segmentUrls.length);
  try {
    await Promise.all(
      Array.from({ length: workers }, () =>
        worker().catch((err) => {
          localAbort.abort(err instanceof Error ? err : new Error("HLS subtitle worker failed"));
          throw err;
        })
      )
    );
  } finally {
    localAbort.abort();
  }
  signal.throwIfAborted();
  if (segmentPayloads.some((seg) => seg === undefined)) {
    throw new Error("HLS subtitle download incomplete");
  }
  return convertHlsWebVttSegmentsToSrt(segmentPayloads as Uint8Array[]);
}

/**
 * Download and convert optional subtitle tracks into the job staging directory.
 * Failures on individual tracks are logged as warnings and never fail the video download.
 */
export async function stageSubtitlesForDownload(
  downloadUrl: string,
  stagingDirectory: string,
  baseFilename: string,
  signal?: AbortSignal,
  prefetchedCatalogueSubtitleUrl?: string | null,
  directTracks?: readonly DownloadSubtitleCandidate[]
): Promise<StagedSubtitleTrack[]> {
  signal?.throwIfAborted();
  const candidates = await resolveSubtitleCandidates(
    downloadUrl,
    prefetchedCatalogueSubtitleUrl,
    directTracks
  );
  if (candidates.length === 0) return [];

  let proxyUrl: string | null;
  try {
    proxyUrl = await resolveStreamingProxyUrl(undefined, downloadUrl);
  } catch (error) {
    // Never fall back to direct unproxied traffic when a streaming proxy is misconfigured.
    logger.warn(
      "Subtitles",
      "Invalid streaming proxy configuration; skipping optional subtitles",
      describeError(error)
    );
    return [];
  }

  const staged: StagedSubtitleTrack[] = [];
  for (let idx = 0; idx < candidates.length; idx++) {
    const candidate = candidates[idx];
    if (signal?.aborted) break;
    try {
      let srt: string;
      if (isHlsSubtitleTrack(candidate)) {
        const trackSignal = AbortSignal.any([
          ...(signal ? [signal] : []),
          AbortSignal.timeout(HLS_SUBTITLE_OVERALL_TIMEOUT_MS),
        ]);
        srt = await fetchHlsSubtitleSrt(candidate.url, trackSignal, proxyUrl);
      } else {
        const budget = new HttpRequestBudget(2, SUBTITLE_TIMEOUT_MS);
        const trackSignal = AbortSignal.any([
          ...(signal ? [signal] : []),
          AbortSignal.timeout(SUBTITLE_TIMEOUT_MS),
        ]);
        if (!proxyUrl) await assertPublicHostnameResolves(candidate.url);
        const response = await fetchWithRetry(
          candidate.url,
          {
            redirect: "error",
            headers: {
              Accept: "text/vtt,application/ttml+xml,application/xml,text/xml,*/*;q=0.1",
            },
            signal: trackSignal,
          },
          { requestBudget: budget, maxRetries: 0, proxyUrl }
        );
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          logger.warn(
            "Subtitles",
            "Optional subtitle fetch returned non-OK status; skipping track",
            {
              status: response.status,
              language: candidate.language,
            }
          );
          continue;
        }
        const bytes = await readBoundedProviderBytes(
          response,
          budget.deadlineAt,
          MAX_SUBTITLE_BYTES,
          trackSignal
        );
        srt = convertSubtitleToSrt(
          bytes,
          candidate.format === "hls" ? undefined : candidate.format
        );
      }
      const stagedPath = path.join(
        stagingDirectory,
        `.${baseFilename}.sub-${idx}.${candidate.language}.srt`
      );
      await fs.writeFile(stagedPath, srt, { encoding: "utf8", flag: "wx" });
      staged.push({
        path: stagedPath,
        language: normalizeLanguageIso639_2(candidate.language) ?? "deu",
        hearingImpaired: Boolean(candidate.hearingImpaired),
        forced: Boolean(candidate.forced),
        ...(candidate.label ? { label: candidate.label } : {}),
      });
    } catch (error) {
      if (signal?.aborted) break;
      logger.warn("Subtitles", "Optional subtitle download/parse failed; keeping video download", {
        language: candidate.language,
        ...describeError(error),
      });
    }
  }
  return staged;
}

/** Compute Arr-compatible sidecar `.srt` filenames (`<base>.<lang>[.sdh|.forced][.N].srt`). */
export function buildSidecarSubtitleFilenames(
  baseFilename: string,
  tracks: StagedSubtitleTrack[]
): Array<{ track: StagedSubtitleTrack; filename: string }> {
  const used = new Map<string, number>();
  return tracks.map((track) => {
    const flags = [
      track.language,
      ...(track.hearingImpaired ? ["sdh"] : []),
      ...(track.forced ? ["forced"] : []),
    ].join(".");
    const count = (used.get(flags) ?? 0) + 1;
    used.set(flags, count);
    const suffix = count === 1 ? flags : `${flags}.${count}`;
    return { track, filename: `${baseFilename}.${suffix}.srt` };
  });
}
