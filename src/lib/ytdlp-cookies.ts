import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PingufunkError } from "./errors";

export const YTDLP_COOKIES_ENV = "PINGUFUNK_YTDLP_COOKIES_FILE";
export const MAX_YTDLP_COOKIES_BYTES = 1024 * 1024;

export type YoutubeCookiesStatus = "present" | "missing" | "invalid";

/**
 * Raised when `PINGUFUNK_YTDLP_COOKIES_FILE` is set but points to a missing, relative,
 * symlinked, empty, binary, or oversized file. Never embeds the configured path or contents.
 */
export class YoutubeCookiesConfigurationError extends PingufunkError {
  constructor() {
    super("YouTube cookies file configuration is invalid", {
      code: "YOUTUBE_COOKIES_CONFIG_ERROR",
      httpStatus: 503,
    });
  }
}

/**
 * Read and strictly validate `PINGUFUNK_YTDLP_COOKIES_FILE` once via `O_RDONLY | O_NOFOLLOW`.
 * Unset returns `{ configured: false, content: null }`; any invalid configuration fails closed.
 */
export async function readYoutubeCookiesContent(): Promise<
  { configured: false; content: null } | { configured: true; content: Buffer }
> {
  const raw = process.env[YTDLP_COOKIES_ENV];
  if (raw === undefined) {
    return { configured: false, content: null };
  }
  if (!raw || raw.trim() !== raw || /[\0\r\n]/.test(raw) || !path.isAbsolute(raw)) {
    throw new YoutubeCookiesConfigurationError();
  }

  try {
    const openFlags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
    const handle = await fs.open(raw, openFlags);
    let content: Buffer;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_YTDLP_COOKIES_BYTES) {
        throw new YoutubeCookiesConfigurationError();
      }
      // Bounded read capped at MAX_YTDLP_COOKIES_BYTES + 1 bytes so a file growing between
      // stat() and read() can never cause unbounded memory allocation.
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const buf = Buffer.allocUnsafe(Math.min(65_536, MAX_YTDLP_COOKIES_BYTES + 1));
      while (totalBytes <= MAX_YTDLP_COOKIES_BYTES) {
        const remaining = MAX_YTDLP_COOKIES_BYTES + 1 - totalBytes;
        const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, remaining), null);
        if (bytesRead === 0) break;
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
        totalBytes += bytesRead;
      }
      if (totalBytes === 0 || totalBytes > MAX_YTDLP_COOKIES_BYTES) {
        throw new YoutubeCookiesConfigurationError();
      }
      content = Buffer.concat(chunks, totalBytes);
    } finally {
      await handle.close();
    }
    if (content.includes(0)) {
      throw new YoutubeCookiesConfigurationError();
    }
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(content);
    if (!decoded.trim()) {
      throw new YoutubeCookiesConfigurationError();
    }
    return { configured: true, content };
  } catch (error) {
    if (error instanceof YoutubeCookiesConfigurationError) {
      throw error;
    }
    throw new YoutubeCookiesConfigurationError();
  }
}

/**
 * Run a YouTube `yt-dlp` operation with an ephemeral, owner-only (`0600`) writable copy
 * of the validated cookies file.
 * - Compatible with read-only mounts such as Docker Swarm `/run/secrets/*` (where `yt-dlp`'s
 *   on-exit cookie jar save would otherwise fail with EACCES/EROFS).
 * - Eliminates TOCTOU symlink swaps between validation and subprocess execution and isolates
 *   concurrent metadata calls from mutating each other's cookie jar.
 */
export async function withEphemeralYoutubeCookiesFile<T>(
  fn: (cookiesPath: string | null) => Promise<T>
): Promise<T> {
  const resolved = await readYoutubeCookiesContent();
  if (!resolved.configured) {
    return fn(null);
  }

  let tempDir: string | null = null;
  try {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pf-yt-cookies-"));
    await fs.chmod(tempDir, 0o700).catch(() => {});
    const cookiesPath = path.join(tempDir, "cookies.txt");
    await fs.writeFile(cookiesPath, resolved.content, { mode: 0o600 });
    return await fn(cookiesPath);
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function getYoutubeCookiesStatus(): Promise<YoutubeCookiesStatus> {
  try {
    const resolved = await readYoutubeCookiesContent();
    return resolved.configured ? "present" : "missing";
  } catch (error) {
    if (error instanceof YoutubeCookiesConfigurationError) {
      return "invalid";
    }
    throw error;
  }
}
