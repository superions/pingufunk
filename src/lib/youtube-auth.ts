import { open } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { CredentialConfigurationError, externalCredential } from "./credential-settings";
import { getYoutubeCookiesFilePath } from "./env";
import { PingufunkError } from "./errors";

export class YoutubeCookiesConfigurationError extends PingufunkError {
  constructor() {
    super("YouTube cookies file configuration is invalid", {
      code: "YOUTUBE_COOKIES_CONFIG_ERROR",
      httpStatus: 503,
    });
  }
}

export type YoutubeAuthStatus = "present" | "missing" | "invalid";

/**
 * Validate and resolve the optional path-only `PINGUFUNK_YOUTUBE_COOKIES_FILE` setting.
 * Fails closed on relative paths, symlinks (`O_NOFOLLOW`), directories, unreadable or empty files,
 * and never logs the configured file path or cookie contents.
 */
export async function resolveYoutubeCookiesFile(): Promise<string | null> {
  const raw = process.env.PINGUFUNK_YOUTUBE_COOKIES_FILE;
  if (raw === undefined || raw === "") return null;

  let filePath: string;
  try {
    const validated = getYoutubeCookiesFilePath();
    if (!validated || !path.isAbsolute(validated)) {
      throw new YoutubeCookiesConfigurationError();
    }
    filePath = validated;
  } catch {
    throw new YoutubeCookiesConfigurationError();
  }

  try {
    const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size <= 0) {
        throw new YoutubeCookiesConfigurationError();
      }
    } finally {
      await handle.close();
    }
    return filePath;
  } catch (error) {
    if (error instanceof YoutubeCookiesConfigurationError) throw error;
    throw new YoutubeCookiesConfigurationError();
  }
}

export async function getYoutubeCookiesFileStatus(): Promise<YoutubeAuthStatus> {
  try {
    const resolved = await resolveYoutubeCookiesFile();
    return resolved ? "present" : "missing";
  } catch {
    return "invalid";
  }
}

/**
 * Resolve optional YouTube Proof-of-Origin (PO) token from `PINGUFUNK_YOUTUBE_PO_TOKEN(_FILE)`.
 * Rejects whitespace, semicolons, and control characters so `--extractor-args` cannot be injected.
 */
export async function resolveYoutubePoToken(): Promise<string | null> {
  const { configured, value } = await externalCredential("PINGUFUNK_YOUTUBE_PO_TOKEN");
  if (!configured || !value) return null;
  if (value.length > 2048 || /[\s;\x00-\x1f\x7f]/.test(value)) {
    throw new CredentialConfigurationError();
  }
  return value;
}

export async function getYoutubePoTokenStatus(): Promise<YoutubeAuthStatus> {
  try {
    const resolved = await resolveYoutubePoToken();
    return resolved ? "present" : "missing";
  } catch {
    return "invalid";
  }
}

/**
 * Build the `yt-dlp` `--extractor-args` value for YouTube metadata extraction.
 * Preserves explicit `<client>+<token>` PO-token syntax or defaults bare tokens to `web.gvs+<token>`.
 */
export function buildYoutubeExtractorArgs(poToken: string | null): string {
  if (!poToken) return "youtube:lang=de";
  const qualified = poToken.includes("+") ? poToken : `web.gvs+${poToken}`;
  return `youtube:lang=de;po_token=${qualified}`;
}
