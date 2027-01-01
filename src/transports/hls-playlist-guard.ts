import { SourceDownloadError } from "@/lib/download-failure";
import { isSafeDownloadUrl, type HostLookupFn } from "@/lib/ip-safety";
import { pinnedPublicFetch } from "@/lib/pinned-fetch";
import { proxiedFetch } from "@/lib/proxy-fetch";

const MAX_PLAYLIST_BYTES = 1024 * 1024;
/** Allows long 2–3 h CMAF media playlists (~15k lines) while `MAX_PLAYLIST_BYTES` bounds memory/CPU. */
const MAX_PLAYLIST_LINES = 65_536;
const MAX_PLAYLISTS_INSPECTED = 96;
const MAX_PLAYLIST_DEPTH = 2;
const SINGLE_FETCH_TIMEOUT_MS = 8_000;
const OVERALL_GUARD_TIMEOUT_MS = 20_000;
const CHILD_CONCURRENCY = 6;

/** Control and Python `str.splitlines()`-only separators that could cause parser differentials. */
const FORBIDDEN_PLAYLIST_CHARS =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/u;

const CHILD_PLAYLIST_TAGS = new Set([
  "#EXT-X-MEDIA",
  "#EXT-X-I-FRAME-STREAM-INF",
  "#EXT-X-RENDITION-REPORT",
]);

const ATTRIBUTE_LIST_TAGS = new Set([
  ...CHILD_PLAYLIST_TAGS,
  "#EXT-X-KEY",
  "#EXT-X-SESSION-KEY",
  "#EXT-X-MAP",
  "#EXT-X-PART",
  "#EXT-X-PRELOAD-HINT",
  "#EXT-X-SESSION-DATA",
  "#EXT-X-CONTENT-STEERING",
  "#EXT-X-DATERANGE",
]);

const URI_KEY_TOKEN = /(?:^|[^a-z])uri(?:$|[^a-z])/i;
const UNKNOWN_TAG_ATTR_OR_URI = /^(?:[A-Z0-9-]+\s*=)|(?:^|[^a-z])uri(?:$|[^a-z])|:\/\/|file:/i;

export interface HlsPlaylistGuardOptions {
  lookupHost?: HostLookupFn;
  /** Optional validated streaming proxy URL; when set, manifests are fetched through the proxy. */
  proxyUrl?: string | null;
  maxDepth?: number;
  maxPlaylists?: number;
  fetchTimeoutMs?: number;
  overallTimeoutMs?: number;
}

function isLikelyPlaylistPath(url: URL): boolean {
  const lower = url.pathname.toLowerCase();
  return lower.endsWith(".m3u8") || lower.endsWith(".m3u");
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new SourceDownloadError("Blocked download target");
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        throw new SourceDownloadError("Blocked download target");
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

/**
 * Strictly parse an `#EXT-X-*` attribute list and return all `URI` and `*-URI` values.
 * Fails closed on unbalanced quotes, quote-desync tokens, duplicate URI attributes, or
 * non-canonical/lowercase `*uri*` keys to prevent parser differentials against `yt-dlp`/`ffmpeg`.
 */
function extractStrictTagUris(attrPart: string): string[] {
  const input = attrPart.trim();
  if (!input || (!input.includes("=") && !input.includes('"'))) {
    return [];
  }

  const uris: string[] = [];
  const seenUriKeys = new Set<string>();
  let i = 0;

  while (i < input.length) {
    while (i < input.length && (input[i] === " " || input[i] === "\t")) i++;
    if (i >= input.length) break;

    const eqIndex = input.indexOf("=", i);
    if (eqIndex <= i) {
      throw new SourceDownloadError("Blocked download target");
    }

    const key = input.slice(i, eqIndex).trim();
    if (!key || !/^[A-Za-z0-9_-]+$/.test(key)) {
      throw new SourceDownloadError("Blocked download target");
    }
    i = eqIndex + 1;
    if (i >= input.length) {
      throw new SourceDownloadError("Blocked download target");
    }

    let value: string;
    if (input[i] === '"') {
      i++;
      const start = i;
      while (i < input.length && input[i] !== '"') {
        i++;
      }
      if (i >= input.length) {
        // Unbalanced quote.
        throw new SourceDownloadError("Blocked download target");
      }
      value = input.slice(start, i);
      i++; // consume closing quote
      while (i < input.length && (input[i] === " " || input[i] === "\t")) i++;
      if (i < input.length) {
        if (input[i] !== ",") {
          // Trailing characters after closing quote (quote-desync smuggling).
          throw new SourceDownloadError("Blocked download target");
        }
        i++; // consume comma
      }
    } else {
      const start = i;
      while (i < input.length && input[i] !== ",") {
        if (input[i] === '"') {
          // Stray quote inside unquoted attribute value (quote-desync smuggling).
          throw new SourceDownloadError("Blocked download target");
        }
        i++;
      }
      value = input.slice(start, i).trim();
      if (i < input.length && input[i] === ",") i++;
    }

    const isCanonicalUriKey = key === "URI" || (/^[A-Z0-9-]+$/.test(key) && key.endsWith("-URI"));
    if (isCanonicalUriKey) {
      if (seenUriKeys.has(key) || !value.trim()) {
        throw new SourceDownloadError("Blocked download target");
      }
      seenUriKeys.add(key);
      uris.push(value);
    } else if (URI_KEY_TOKEN.test(key)) {
      // Reject lowercase or non-standard `*uri*` attributes (e.g. `uri=`, `Server-Uri=`)
      // without false-positiving on English words such as `X-SECURITY`.
      throw new SourceDownloadError("Blocked download target");
    }
  }

  return uris;
}

interface ExtractedPlaylistRefs {
  uris: string[];
  childPlaylists: string[];
}

function extractPlaylistReferences(text: string, baseUrl: string): ExtractedPlaylistRefs {
  const normalized = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (FORBIDDEN_PLAYLIST_CHARS.test(normalized)) {
    throw new SourceDownloadError("Blocked download target");
  }
  const lines = normalized.split(/\r\n|\r|\n/);
  if (lines[0]?.trim() !== "#EXTM3U") {
    throw new SourceDownloadError("Blocked download target");
  }
  if (lines.length > MAX_PLAYLIST_LINES) {
    throw new SourceDownloadError("Blocked download target");
  }

  const uris: string[] = [];
  const childPlaylists: string[] = [];
  let expectVariantUri = false;

  const resolveUri = (raw: string): URL => {
    const trimmed = raw.trim();
    if (!trimmed) throw new SourceDownloadError("Blocked download target");
    try {
      return new URL(trimmed, baseUrl);
    } catch {
      throw new SourceDownloadError("Blocked download target");
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (!line.startsWith("#")) {
      const resolved = resolveUri(line);
      resolved.hash = "";
      const href = resolved.toString();
      uris.push(href);
      if (expectVariantUri || isLikelyPlaylistPath(resolved)) {
        childPlaylists.push(href);
      }
      expectVariantUri = false;
      continue;
    }

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      expectVariantUri = true;
      continue;
    }

    if (line.startsWith("#EXT-X-")) {
      const colonIdx = line.indexOf(":");
      if (colonIdx > 0) {
        const tag = line.slice(0, colonIdx);
        const attrPart = line.slice(colonIdx + 1);
        const trimmedAttr = attrPart.trim();
        if (!ATTRIBUTE_LIST_TAGS.has(tag) && !UNKNOWN_TAG_ATTR_OR_URI.test(trimmedAttr)) {
          // Skip opaque scalar/vendor tags (e.g. `#EXT-X-OATCLS-SCTE35:...=` base64 padding).
          continue;
        }
        if (!trimmedAttr.includes("=") && !trimmedAttr.includes('"')) {
          // Reject bare URI values on unknown `#EXT-X-*` tags instead of silently returning empty.
          if (/(?::\/\/|\bfile:)/i.test(trimmedAttr)) {
            throw new SourceDownloadError("Blocked download target");
          }
          continue;
        }
        const tagUris = extractStrictTagUris(attrPart);
        for (const rawUri of tagUris) {
          const resolved = resolveUri(rawUri);
          resolved.hash = "";
          const href = resolved.toString();
          uris.push(href);
          if (CHILD_PLAYLIST_TAGS.has(tag) || isLikelyPlaylistPath(resolved)) {
            childPlaylists.push(href);
          }
        }
      }
    }
  }

  return { uris, childPlaylists };
}

/**
 * Fail-closed SSRF validator for HLS playlists before spawning `yt-dlp`.
 * Fetches the root playlist and referenced child playlists with `redirect: "manual"`,
 * rejecting non-200 responses, non-`#EXTM3U` payloads, control/line-separator smuggling,
 * parser-differential attributes, oversized manifests, and any variant, rendition, media segment,
 * `#EXT-X-KEY`, `#EXT-X-MAP`, `#EXT-X-CONTENT-STEERING`, or LL-HLS URI pointing to private,
 * loopback, link-local, credentialed, or non-HTTP(S) targets.
 */
export async function assertSafeHlsPlaylistTree(
  playlistUrl: string,
  parentSignal?: AbortSignal,
  options?: HlsPlaylistGuardOptions
): Promise<void> {
  if (parentSignal?.aborted) {
    throw new SourceDownloadError("Stream download interrupted");
  }
  const maxDepth = options?.maxDepth ?? MAX_PLAYLIST_DEPTH;
  const maxPlaylists = options?.maxPlaylists ?? MAX_PLAYLISTS_INSPECTED;
  const fetchTimeoutMs = options?.fetchTimeoutMs ?? SINGLE_FETCH_TIMEOUT_MS;
  const overallTimeoutMs = options?.overallTimeoutMs ?? OVERALL_GUARD_TIMEOUT_MS;
  const lookupOpt = options?.lookupHost ? { lookupHost: options.lookupHost } : undefined;

  const internalAbort = new AbortController();
  const overallTimeout = AbortSignal.timeout(overallTimeoutMs);
  const guardSignal = parentSignal
    ? AbortSignal.any([parentSignal, overallTimeout, internalAbort.signal])
    : AbortSignal.any([overallTimeout, internalAbort.signal]);

  const proxyUrl = options?.proxyUrl?.trim() || null;
  const validatedHosts = new Set<string>();
  const validateTarget = async (rawUrl: string): Promise<void> => {
    if (!isSafeDownloadUrl(rawUrl)) {
      throw new SourceDownloadError("Blocked download target");
    }
    if (proxyUrl) return;
    const parsed = new URL(rawUrl);
    const hostKey = parsed.hostname.toLowerCase();
    if (validatedHosts.has(hostKey)) return;
    try {
      const { resolveVerifiedPublicAddresses } = await import("@/lib/ip-safety");
      await resolveVerifiedPublicAddresses(rawUrl, lookupOpt);
    } catch {
      throw new SourceDownloadError("Blocked download target");
    }
    validatedHosts.add(hostKey);
  };

  const visited = new Set<string>();
  let inspectedCount = 0;

  const inspectPlaylist = async (url: string, depth: number): Promise<void> => {
    if (parentSignal?.aborted) {
      throw new SourceDownloadError("Stream download interrupted");
    }
    if (internalAbort.signal.aborted) {
      throw new SourceDownloadError("Blocked download target");
    }
    if (visited.has(url)) return;
    if (inspectedCount >= maxPlaylists) {
      throw new SourceDownloadError("Blocked download target");
    }
    visited.add(url);
    inspectedCount++;

    if (proxyUrl && !isSafeDownloadUrl(url)) {
      throw new SourceDownloadError("Blocked download target");
    }

    let response: Response;
    const reqSignal = AbortSignal.any([guardSignal, AbortSignal.timeout(fetchTimeoutMs)]);
    const reqInit: RequestInit = {
      method: "GET",
      redirect: "manual",
      signal: reqSignal,
    };
    try {
      response = proxyUrl
        ? await proxiedFetch(url, reqInit, proxyUrl)
        : await pinnedPublicFetch(url, reqInit, lookupOpt);
    } catch {
      if (parentSignal?.aborted) {
        throw new SourceDownloadError("Stream download interrupted");
      }
      throw new SourceDownloadError("Blocked download target");
    }

    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new SourceDownloadError("Blocked download target");
    }

    let body: string;
    try {
      body = await readBoundedText(response, MAX_PLAYLIST_BYTES, reqSignal);
    } catch (error) {
      if (parentSignal?.aborted) {
        throw new SourceDownloadError("Stream download interrupted");
      }
      if (error instanceof SourceDownloadError) throw error;
      throw new SourceDownloadError("Blocked download target");
    }

    const { uris, childPlaylists } = extractPlaylistReferences(body, url);
    for (const uri of uris) {
      await validateTarget(uri);
    }

    const uniqueChildren = [...new Set(childPlaylists)].filter((child) => !visited.has(child));
    if (uniqueChildren.length === 0) return;
    // Fail closed if nested child playlists exceed maxDepth or maxPlaylists so deep/wide trees
    // cannot smuggle uninspected segments or key URIs past the guard.
    if (depth >= maxDepth || inspectedCount + uniqueChildren.length > maxPlaylists) {
      throw new SourceDownloadError("Blocked download target");
    }

    let cursor = 0;
    const worker = async () => {
      while (cursor < uniqueChildren.length && !guardSignal.aborted) {
        const nextUrl = uniqueChildren[cursor++];
        await inspectPlaylist(nextUrl, depth + 1);
      }
    };
    const workerCount = Math.min(CHILD_CONCURRENCY, uniqueChildren.length);
    try {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    } catch (error) {
      internalAbort.abort();
      throw error;
    }
  };

  try {
    await inspectPlaylist(playlistUrl, 0);
  } finally {
    internalAbort.abort();
  }
}
