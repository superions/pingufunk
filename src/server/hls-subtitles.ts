import { readBoundedProviderBytes } from "@/lib/bounded-provider-json";
import { extractHlsPlaylistUris } from "@/lib/hls-manifest";
import { safeFetch, type ProxyScope } from "@/lib/http-transport";
import {
  assertSafePublicDownloadTarget,
  BlockedTargetError,
  isLoopbackTestHttpUrl,
} from "@/lib/ip-safety";
import {
  MAX_SUBTITLE_BYTES,
  parseSubtitleTimestampMs,
  parseWebVttCues,
  renderSrtCues,
  type SubtitleCue,
} from "@/lib/subtitle-convert";

const HLS_SUB_MAX_REDIRECTS = 3;
const HLS_SUB_MAX_SEGMENTS = 300;
const HLS_SUB_MAX_PLAYLIST_BYTES = 1024 * 1024;
const HLS_SUB_DEFAULT_TIMEOUT_MS = 30_000;
const HLS_SUB_OVERLAP_TOLERANCE_MS = 250;

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 504);
}

/**
 * Fetch an HTTP(S) subtitle resource with strict per-hop SSRF validation (up to 3 redirects)
 * and at most 1 bounded retry on transient 5xx/network failures.
 */
export async function fetchSafeSubtitleBytes(
  initialUrl: string,
  options: {
    maxBytes: number;
    deadlineAt: number;
    signal?: AbortSignal;
    proxyScope?: ProxyScope;
    accept?: string;
    maxRetries?: number;
  }
): Promise<{ finalUrl: string; bytes: Buffer }> {
  const maxRetries = options.maxRetries ?? 1;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      let currentUrl = initialUrl;
      for (let hop = 0; hop <= HLS_SUB_MAX_REDIRECTS; hop++) {
        options.signal?.throwIfAborted();
        await assertSafePublicDownloadTarget(currentUrl);
        const remainingMs = Math.max(1, options.deadlineAt - Date.now());
        const hopSignal = AbortSignal.any([
          ...(options.signal ? [options.signal] : []),
          AbortSignal.timeout(remainingMs),
        ]);
        const response = await safeFetch(
          currentUrl,
          {
            redirect: "manual",
            headers: {
              Accept:
                options.accept ??
                "application/vnd.apple.mpegurl,text/vtt,application/ttml+xml,application/xml,*/*;q=0.1",
            },
            signal: hopSignal,
          },
          { networkPolicy: "public", proxyScope: options.proxyScope }
        );

        if (response.status >= 300 && response.status < 400) {
          void response.body?.cancel().catch(() => {});
          const location = response.headers.get("location");
          if (!location || hop === HLS_SUB_MAX_REDIRECTS) {
            throw new Error(`Subtitle redirect rejected (${response.status})`);
          }
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }

        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          const err = Object.assign(new Error(`Subtitle HTTP ${response.status}`), {
            retryable: isRetryableStatus(response.status),
          });
          throw err;
        }

        const bytes = await readBoundedProviderBytes(
          response,
          options.deadlineAt,
          options.maxBytes,
          hopSignal
        );
        return { finalUrl: currentUrl, bytes };
      }
      throw new Error("Subtitle redirect limit exceeded");
    } catch (error) {
      lastError = error;
      if (error instanceof BlockedTargetError || options.signal?.aborted) {
        throw error;
      }
      const isRetryable =
        typeof error === "object" &&
        error !== null &&
        "retryable" in error &&
        (error as { retryable?: unknown }).retryable === false
          ? false
          : !(
              error instanceof Error && /HTTP (?:400|401|403|404|410)|redirect/i.test(error.message)
            );
      if (!isRetryable || attempt >= maxRetries || Date.now() >= options.deadlineAt) {
        throw error;
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Subtitle fetch failed");
}

/**
 * Parse RFC-8216 §3.5 `X-TIMESTAMP-MAP=LOCAL:HH:MM:SS.mmm,MPEGTS:NNNNN` (attributes in any order)
 * and return the millisecond offset to add to segment-local WebVTT cue timestamps.
 */
export function parseXTimestampMapOffsetMs(vttText: string): number {
  const headerLines = vttText.replace(/\r\n/g, "\n").split("\n", 12);
  for (const rawLine of headerLines) {
    const line = rawLine.trim();
    if (!line.startsWith("X-TIMESTAMP-MAP")) continue;
    const payload = line.replace(/^X-TIMESTAMP-MAP\s*=\s*/i, "");
    let localMs: number | null = null;
    let mpegts: number | null = null;
    for (const part of payload.split(",")) {
      const trimmed = part.trim();
      if (/^LOCAL:/i.test(trimmed)) {
        localMs = parseSubtitleTimestampMs(trimmed.slice("LOCAL:".length));
      } else if (/^MPEGTS:/i.test(trimmed)) {
        const rawTicks = trimmed.slice("MPEGTS:".length).trim();
        if (/^\d+$/.test(rawTicks)) {
          const parsed = Number(rawTicks);
          if (Number.isSafeInteger(parsed) && parsed >= 0) mpegts = parsed;
        }
      }
    }
    if (localMs !== null && mpegts !== null) {
      return Math.round(mpegts / 90) - localMs;
    }
  }
  return 0;
}

/**
 * Sort, deduplicate, and merge overlapping or adjacent identical cues across HLS segment
 * boundaries so cues spanning two WebVTT segments become one continuous SRT entry.
 */
export function mergeStitchedSubtitleCues(cues: readonly SubtitleCue[]): SubtitleCue[] {
  const normalized = cues
    .map((cue) => ({
      startMs: Math.max(0, Math.round(cue.startMs)),
      endMs: Math.max(0, Math.round(cue.endMs)),
      text: cue.text
        .split(/\r?\n/)
        .map((line) => line.replace(/[ \t]+/g, " ").trim())
        .filter(Boolean)
        .join("\n")
        .trim(),
    }))
    .filter((cue) => cue.text.length > 0 && cue.endMs > cue.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.text.localeCompare(b.text));

  const merged: SubtitleCue[] = [];
  for (const cue of normalized) {
    const prev = merged.at(-1);
    if (
      prev &&
      prev.text === cue.text &&
      cue.startMs <= prev.endMs + HLS_SUB_OVERLAP_TOLERANCE_MS
    ) {
      prev.endMs = Math.max(prev.endMs, cue.endMs);
      continue;
    }
    // Also skip exact duplicates that overlap an earlier active cue (for multi-speaker lines).
    const duplicate = merged.some(
      (existing) =>
        existing.text === cue.text &&
        Math.abs(existing.startMs - cue.startMs) <= HLS_SUB_OVERLAP_TOLERANCE_MS &&
        Math.abs(existing.endMs - cue.endMs) <= HLS_SUB_OVERLAP_TOLERANCE_MS
    );
    if (duplicate) continue;
    merged.push({ ...cue });
  }
  return merged;
}

/**
 * Fetch an HLS `.m3u8` segmented WebVTT subtitle playlist, validate every segment URL against
 * `ip-safety.ts`, apply RFC-8216 `X-TIMESTAMP-MAP` synchronization, deduplicate overlapping
 * boundary cues, and render clean UTF-8 SRT.
 */
export async function fetchHlsWebVttAsSrt(
  playlistUrl: string,
  options: {
    signal?: AbortSignal;
    proxyScope?: ProxyScope;
    timeoutMs?: number;
  } = {}
): Promise<string> {
  const deadlineAt = Date.now() + (options.timeoutMs ?? HLS_SUB_DEFAULT_TIMEOUT_MS);
  const { finalUrl, bytes } = await fetchSafeSubtitleBytes(playlistUrl, {
    maxBytes: HLS_SUB_MAX_PLAYLIST_BYTES,
    deadlineAt,
    signal: options.signal,
    proxyScope: options.proxyScope,
    accept: "application/vnd.apple.mpegurl,application/x-mpegURL,text/plain,*/*;q=0.1",
  });

  const playlistText = bytes.toString("utf8").replace(/^\uFEFF/, "");
  let allowLoopbackTest = false;
  try {
    allowLoopbackTest = isLoopbackTestHttpUrl(new URL(finalUrl));
  } catch {
    allowLoopbackTest = false;
  }

  const extracted = extractHlsPlaylistUris(playlistText, finalUrl, { allowLoopbackTest });
  const segmentUrls = extracted.uris.slice(0, HLS_SUB_MAX_SEGMENTS);
  if (segmentUrls.length === 0) {
    throw new Error("HLS subtitle playlist contains no media segments");
  }

  const allCues: SubtitleCue[] = [];
  let totalBytes = 0;

  for (const segUrl of segmentUrls) {
    options.signal?.throwIfAborted();
    const remainingBudget = MAX_SUBTITLE_BYTES - totalBytes;
    if (remainingBudget <= 0) break;

    const seg = await fetchSafeSubtitleBytes(segUrl, {
      maxBytes: remainingBudget,
      deadlineAt,
      signal: options.signal,
      proxyScope: options.proxyScope,
      accept: "text/vtt,text/plain,*/*;q=0.1",
    });
    totalBytes += seg.bytes.byteLength;
    const vttText = seg.bytes.toString("utf8").replace(/^\uFEFF/, "");
    const offsetMs = parseXTimestampMapOffsetMs(vttText);
    const cues = parseWebVttCues(vttText);
    for (const cue of cues) {
      allCues.push({
        startMs: cue.startMs + offsetMs,
        endMs: cue.endMs + offsetMs,
        text: cue.text,
      });
    }
  }

  const merged = mergeStitchedSubtitleCues(allCues);
  if (merged.length === 0) {
    throw new Error("HLS WebVTT segments contained no valid subtitle cues");
  }
  return renderSrtCues(merged);
}
