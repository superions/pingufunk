import { spawn } from "child_process";
import * as fs from "fs/promises";
import { bindOwnedProcessAbort, buildSafeChildEnv } from "@/lib/owned-process";
import {
  buildYoutubeExtractorArgs,
  resolveYoutubeCookiesFile,
  resolveYoutubePoToken,
} from "@/lib/youtube-auth";
import { buildBaseYtdlpArgs, getConfiguredYtdlpPath, getYtdlpProxyUrl } from "@/lib/ytdlp-binary";
import { youtubeInput, type YoutubeInput } from "@/lib/youtube-catalogue";

const DEFAULT_MAX_ENTRIES_PER_SOURCE = 1000;
const MIN_MAX_ENTRIES_PER_SOURCE = 100;
const MAX_MAX_ENTRIES_PER_SOURCE = 5000;
const DEFAULT_SLEEP_REQUESTS_SECONDS = 0.75;
const DEFAULT_MAX_429_RETRIES = 2;
const DEFAULT_429_BACKOFF_BASE_MS = 1_500;
const RATE_LIMIT_STDERR_PATTERN =
  /(?:HTTP Error 429|Too Many Requests|\b429\b.*(?:rate|limit|many))/i;

export interface YoutubeMetadataOptions {
  /** Configured `youtube.maxEntriesPerSource` upper bound (`100..5000`, default `1000`). */
  maxEntries?: number;
  /** `--sleep-requests` pacing delay in seconds (default `0.75`). */
  sleepRequestsSeconds?: number;
  /** Bounded retries when YouTube responds with HTTP 429 (default `2`, i.e. 3 total attempts). */
  max429Retries?: number;
  /** Base exponential backoff delay in milliseconds for HTTP 429 retries (default `1500`). */
  backoffBaseMs?: number;
  /** Injectable abort-aware sleep hook for deterministic tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export class YoutubeMetadataError extends Error {
  readonly reason:
    "runtime" | "timeout" | "overflow" | "process" | "rate_limited" | "invalid" | "cancelled";

  constructor(
    reason:
      "runtime" | "timeout" | "overflow" | "process" | "rate_limited" | "invalid" | "cancelled"
  ) {
    super(
      {
        runtime: "yt-dlp ist nicht vorhanden oder der konfigurierte Pfad ist nicht erreichbar.",
        timeout: "YouTube-Metadatenabruf wegen Zeitlimit beendet.",
        overflow: "YouTube-Metadatenantwort überschreitet 8 MiB.",
        process: "YouTube-Metadatenprozess fehlgeschlagen.",
        rate_limited: "YouTube meldet Rate-Limiting (HTTP 429); bitte später erneut versuchen.",
        invalid: "YouTube-Metadaten sind unvollständig, ungültig oder widersprüchlich.",
        cancelled: "YouTube-Metadatenabruf abgebrochen.",
      }[reason]
    );
    this.reason = reason;
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new YoutubeMetadataError("cancelled"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new YoutubeMetadataError("cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeMaxEntries(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_MAX_ENTRIES_PER_SOURCE;
  if (
    !Number.isSafeInteger(raw) ||
    raw < MIN_MAX_ENTRIES_PER_SOURCE ||
    raw > MAX_MAX_ENTRIES_PER_SOURCE
  ) {
    throw new YoutubeMetadataError("invalid");
  }
  return raw;
}

type AttemptResult =
  { ok: true; value: unknown } | { ok: false; rateLimited: boolean; error: YoutubeMetadataError };

function runMetadataAttempt(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  input: YoutubeInput,
  signal: AbortSignal,
  confirmUnavailable: boolean,
  detail: boolean
): Promise<AttemptResult> {
  return new Promise((resolve) => {
    const child = spawn(executable, [...args], {
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    const owned = bindOwnedProcessAbort(child, signal);
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    let errorBytes = 0;
    let size = 0;
    let failure: YoutubeMetadataError | undefined;
    const fail = (reason: YoutubeMetadataError["reason"]) => {
      failure ??= new YoutubeMetadataError(reason);
      owned.terminate();
    };
    const timer = setTimeout(() => fail("timeout"), detail ? 15_000 : 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024 || chunks.length >= 8192) fail("overflow");
      else if (!failure) chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errorBytes >= 65536) return;
      const retained = chunk.subarray(0, 65536 - errorBytes);
      errors.push(retained);
      errorBytes += retained.length;
    });
    child.once("error", () => {
      clearTimeout(timer);
      owned.dispose();
      resolve({ ok: false, rateLimited: false, error: new YoutubeMetadataError("process") });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      owned.dispose();
      if (signal.aborted) {
        return resolve({
          ok: false,
          rateLimited: false,
          error: new YoutubeMetadataError("cancelled"),
        });
      }
      if (failure) return resolve({ ok: false, rateLimited: false, error: failure });
      if (code !== 0) {
        const stderrText = Buffer.concat(errors).toString("utf8");
        if (confirmUnavailable && input.kind === "movie") {
          const prefix = `ERROR: [youtube] ${input.id}: `;
          const diagnostic = stderrText
            .split(/\r?\n/)
            .find((line) => line.startsWith(prefix))
            ?.slice(prefix.length);
          if (
            diagnostic &&
            /^(?:Private video(?:\.|$)|Privates Video(?:\.|$)|Video unavailable\b|Video nicht verfügbar\b)/.test(
              diagnostic
            )
          )
            return resolve({ ok: true, value: { id: input.id, availability: "unavailable" } });
        }
        if (RATE_LIMIT_STDERR_PATTERN.test(stderrText)) {
          return resolve({
            ok: false,
            rateLimited: true,
            error: new YoutubeMetadataError("rate_limited"),
          });
        }
        return resolve({
          ok: false,
          rateLimited: false,
          error: new YoutubeMetadataError("process"),
        });
      }
      try {
        resolve({
          ok: true,
          value: JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
          ),
        });
      } catch {
        resolve({ ok: false, rateLimited: false, error: new YoutubeMetadataError("invalid") });
      }
    });
  });
}

/**
 * Metadata-only `yt-dlp` reader with request pacing (`--sleep-requests`), optional fail-closed
 * cookies/PO-Token injection, bounded HTTP-429 exponential backoff, and dynamic playlist bounds.
 */
export async function readYoutubeMetadata(
  input: YoutubeInput,
  offset: number,
  signal: AbortSignal,
  confirmUnavailable = false,
  detail = false,
  options?: YoutubeMetadataOptions
): Promise<unknown> {
  const canonical = youtubeInput(input.url);
  const maxEntries = normalizeMaxEntries(options?.maxEntries);
  if (
    canonical.kind !== input.kind ||
    canonical.id !== input.id ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= maxEntries ||
    offset % 100 !== 0
  )
    throw new YoutubeMetadataError("invalid");
  signal.throwIfAborted();

  // Fail closed on misconfigured/symlinked cookies or PO-token BEFORE touching yt-dlp.
  const [cookiesFile, poToken, proxyUrl] = await Promise.all([
    resolveYoutubeCookiesFile(),
    resolveYoutubePoToken(),
    getYtdlpProxyUrl("youtube"),
  ]);

  const executable = await getConfiguredYtdlpPath();
  try {
    await fs.access(executable);
  } catch {
    throw new YoutubeMetadataError("runtime");
  }

  const sleepRequestsSeconds = options?.sleepRequestsSeconds ?? DEFAULT_SLEEP_REQUESTS_SECONDS;
  const playlistEnd = Math.min(offset + 100, maxEntries);
  const args = [
    ...buildBaseYtdlpArgs(),
    "--simulate",
    "--skip-download",
    ...(detail ? ["--no-playlist"] : ["--flat-playlist"]),
    "--dump-single-json",
    "--extractor-args",
    buildYoutubeExtractorArgs(poToken),
    ...(cookiesFile ? ["--cookies", cookiesFile] : []),
    ...(sleepRequestsSeconds > 0 ? ["--sleep-requests", String(sleepRequestsSeconds)] : []),
    "--no-warnings",
    "--abort-on-error",
    "--retries",
    "0",
    "--extractor-retries",
    "0",
    "--socket-timeout",
    "10",
    "--use-extractors",
    "youtube.*,end",
    "--no-js-runtimes",
    "--js-runtimes",
    `node:${process.execPath}`,
    "--playlist-start",
    String(offset + 1),
    "--playlist-end",
    String(playlistEnd),
    "--",
    input.url,
  ];

  const env = buildSafeChildEnv(process.env, { proxyUrl });
  const max429Retries = Math.max(0, Math.min(4, options?.max429Retries ?? DEFAULT_MAX_429_RETRIES));
  const backoffBaseMs = Math.max(0, options?.backoffBaseMs ?? DEFAULT_429_BACKOFF_BASE_MS);
  const sleep = options?.sleep ?? abortableSleep;

  for (let attempt = 0; attempt <= max429Retries; attempt++) {
    signal.throwIfAborted();
    const outcome = await runMetadataAttempt(
      executable,
      args,
      env,
      input,
      signal,
      confirmUnavailable,
      detail
    );
    if (outcome.ok) return outcome.value;
    if (!outcome.rateLimited || attempt === max429Retries) {
      throw outcome.error;
    }
    const delayMs = backoffBaseMs * 2 ** attempt;
    if (delayMs > 0) {
      await sleep(delayMs, signal);
    }
  }
  throw new YoutubeMetadataError("rate_limited");
}

/** Detail evidence uses the same owned, bounded primitive without a playlist scan. */
export function readYoutubeMediaMetadata(
  videoId: string,
  signal: AbortSignal,
  options?: YoutubeMetadataOptions
): Promise<unknown> {
  return readYoutubeMetadata(youtubeInput(videoId), 0, signal, false, true, options);
}
