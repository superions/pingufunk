import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { berlinWallTimeToEpoch } from "@/lib/content-dates";
import { bindOwnedProcessAbort, buildSafeChildEnv } from "@/lib/owned-process";
import { logger } from "@/lib/logger";
import { catalogueEntryId, type CatalogueEntry } from "./types";

const MAX_DECOMPRESSED_BYTES = 1024 * 1024 * 1024; // 1 GiB safety ceiling
const DEFAULT_DECOMPRESS_TIMEOUT_MS = 5 * 60 * 1000;
// Signed 32-bit integer ceiling matching PostgreSQL INT4 columns (duration, broadcastAt, catalogueUpdatedAt).
const MAX_PG_INT32 = 2_147_483_647;
// 10 TB in MiB — comfortably below Number.MAX_SAFE_INTEGER bytes and PostgreSQL BIGINT.
const MAX_FILMLISTE_SIZE_MB = 10_000_000;

function stripNul(value: string): string {
  return value.includes("\0") ? value.replaceAll("\0", "") : value;
}

function normalizeEpochInt32(epochSeconds: number): number {
  if (!Number.isSafeInteger(epochSeconds) || epochSeconds <= 0 || epochSeconds > MAX_PG_INT32) {
    return 0;
  }
  return epochSeconds;
}

export interface FilmlisteParserOptions {
  /** Skip items shorter than this duration in seconds (0 disables duration filter). */
  minDurationSeconds?: number;
  /** Fallback timestamp (epoch seconds) if header lacks a parseable date. */
  fallbackTimestamp?: number;
  /** Optional counters populated as rows stream through. */
  stats?: FilmlisteParseStats;
}

export interface FilmlisteParseStats {
  totalRows: number;
  acceptedRows: number;
  skippedShortRows: number;
  skippedMalformedRows: number;
}

/** Resolve MediathekView compact URL prefix notation like `12|path-hd.mp4` against base URL. */
export function resolveCompactFilmlisteUrl(baseUrl: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const match = /^(\d+)\|(.*)$/.exec(trimmed);
  if (!match) return "";
  const prefixLength = Number(match[1]);
  if (!Number.isSafeInteger(prefixLength) || prefixLength < 0 || prefixLength > baseUrl.length)
    return "";
  const resolved = `${baseUrl.slice(0, prefixLength)}${match[2]}`;
  return /^https?:\/\//i.test(resolved) ? resolved : "";
}

/** Parse MediathekView duration string (`HH:MM:SS`, `MM:SS`, or numeric seconds) to integer seconds. */
export function parseFilmlisteDuration(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  let seconds = 0;
  if (/^\d+$/.test(trimmed)) {
    seconds = Number(trimmed);
  } else {
    const parts = trimmed.split(":");
    if (parts.length === 3 && parts.every((p) => /^\d+$/.test(p))) {
      seconds = Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
    } else if (parts.length === 2 && parts.every((p) => /^\d+$/.test(p))) {
      seconds = Number(parts[0]) * 60 + Number(parts[1]);
    } else {
      return 0;
    }
  }
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= MAX_PG_INT32 ? seconds : 0;
}

/** Parse Filmliste header timestamp like `05.12.2026, 12:00` (Europe/Berlin) to epoch seconds. */
export function parseFilmlisteHeaderDate(raw: string): number | null {
  const match = /^(\d{2})\.(\d{2})\.(\d{4}),\s*(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!match) return null;
  const [, day, month, year, hour, minute] = match;
  const epochSec = berlinWallTimeToEpoch(
    Number(year),
    Number(month),
    Number(day),
    Number(hour),
    Number(minute)
  );
  if (epochSec === null) return null;
  const epoch = normalizeEpochInt32(epochSec);
  return epoch > 0 ? epoch : null;
}

/** Parse German date + time fields (`DD.MM.YYYY` + `HH:MM:SS` in Europe/Berlin) to INT4-safe epoch seconds. */
function parseBroadcastDate(datumL: string, dateStr: string, timeStr: string): number {
  if (/^\d{8,12}$/.test(datumL.trim())) {
    const parsed = normalizeEpochInt32(Number(datumL.trim()));
    if (parsed > 0) return parsed;
  }
  const dateMatch = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(dateStr.trim());
  if (!dateMatch) return 0;
  const [, day, month, year] = dateMatch;
  const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(timeStr.trim());
  const hour = timeMatch ? Number(timeMatch[1]) : 0;
  const minute = timeMatch ? Number(timeMatch[2]) : 0;
  const second = timeMatch && timeMatch[3] ? Number(timeMatch[3]) : 0;
  const epochSec = berlinWallTimeToEpoch(
    Number(year),
    Number(month),
    Number(day),
    hour,
    minute,
    second
  );
  return epochSec !== null ? normalizeEpochInt32(epochSec) : 0;
}

function parseFilmlisteRow(
  fields: string[],
  state: { lastChannel: string; lastTopic: string; catalogueUpdatedAt: number },
  minDurationSeconds: number,
  stats: FilmlisteParseStats
): CatalogueEntry | null {
  stats.totalRows++;
  if (fields.length < 10) {
    stats.skippedMalformedRows++;
    return null;
  }
  const rawChannel = stripNul(fields[0].trim());
  const rawTopic = stripNul(fields[1].trim());
  const channel = rawChannel || state.lastChannel;
  const topic = rawTopic || state.lastTopic;
  if (rawChannel) state.lastChannel = channel;
  if (rawTopic) state.lastTopic = topic;

  const title = stripNul(fields[2].trim());
  const urlVideo = stripNul(fields[8].trim());
  const urlVideoLow = stripNul(resolveCompactFilmlisteUrl(urlVideo, fields[12] ?? ""));
  const urlVideoHd = stripNul(resolveCompactFilmlisteUrl(urlVideo, fields[14] ?? ""));
  if (!channel || !title || (!urlVideo && !urlVideoHd && !urlVideoLow)) {
    stats.skippedMalformedRows++;
    return null;
  }

  const duration = parseFilmlisteDuration(fields[5] ?? "");
  if (minDurationSeconds > 0 && duration < minDurationSeconds) {
    stats.skippedShortRows++;
    return null;
  }

  const sizeMb = /^\d+$/.test((fields[6] ?? "").trim()) ? Number(fields[6].trim()) : 0;
  const size =
    Number.isSafeInteger(sizeMb) && sizeMb > 0 && sizeMb <= MAX_FILMLISTE_SIZE_MB
      ? sizeMb * 1024 * 1024
      : 0;
  const urlWebsite = stripNul((fields[9] ?? "").trim());
  const urlSubtitle = stripNul((fields[10] ?? "").trim());
  const broadcastAt = parseBroadcastDate(fields[16] ?? "", fields[3] ?? "", fields[4] ?? "");
  const isNew = (fields[19] ?? "").trim().toLowerCase() === "true";

  const entryBase = {
    channel,
    topic,
    title,
    urlVideo,
    urlVideoHd,
  };
  stats.acceptedRows++;
  return {
    id: catalogueEntryId(entryBase),
    channel,
    topic,
    title,
    description: stripNul((fields[7] ?? "").trim()),
    duration,
    size,
    broadcastAt,
    catalogueUpdatedAt: normalizeEpochInt32(state.catalogueUpdatedAt) || broadcastAt,
    urlWebsite,
    urlVideo,
    urlVideoHd,
    urlVideoLow,
    urlSubtitle,
    isNew,
  };
}

/**
 * Incremental streaming parser for MediathekView's official Filmliste JSON format.
 * Reads UTF-8 chunks with O(1) memory (never materializes the 350 MB JSON tree in heap),
 * resolves inherited channel/topic fields and compact URL prefixes, isolates malformed
 * single rows, and filters entries shorter than minDurationSeconds.
 */
export async function* parseFilmlisteJsonStream(
  chunks: AsyncIterable<string | Buffer | Uint8Array>,
  options: FilmlisteParserOptions = {}
): AsyncGenerator<CatalogueEntry> {
  const minDurationSeconds = options.minDurationSeconds ?? 120;
  const stats: FilmlisteParseStats = options.stats ?? {
    totalRows: 0,
    acceptedRows: 0,
    skippedShortRows: 0,
    skippedMalformedRows: 0,
  };
  const state = {
    lastChannel: "",
    lastTopic: "",
    catalogueUpdatedAt: normalizeEpochInt32(
      options.fallbackTimestamp ?? Math.floor(Date.now() / 1000)
    ),
    headerParsed: false,
  };

  type Mode = "outside" | "expect_colon" | "expect_array" | "in_array";
  let mode: Mode = "outside";
  let currentKey = "";
  let inString = false;
  let escapeNext = false;
  let unicodeHex: string | null = null;
  let stringBuf = "";
  let currentArray: string[] = [];
  let inArrayString = false;
  let expectingKey = true;

  const decoder = new TextDecoder("utf-8");

  const decodeChunk = (raw: string | Buffer | Uint8Array): string =>
    typeof raw === "string" ? raw : decoder.decode(raw, { stream: true });

  const processText = function* (text: string): Generator<CatalogueEntry> {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];

      if (inString) {
        if (unicodeHex !== null) {
          if (/^[0-9a-fA-F]$/.test(ch)) {
            unicodeHex += ch;
            if (unicodeHex.length === 4) {
              stringBuf += String.fromCharCode(parseInt(unicodeHex, 16));
              unicodeHex = null;
            }
          } else {
            unicodeHex = null;
          }
          continue;
        }
        if (escapeNext) {
          escapeNext = false;
          switch (ch) {
            case '"':
              stringBuf += '"';
              break;
            case "\\":
              stringBuf += "\\";
              break;
            case "/":
              stringBuf += "/";
              break;
            case "b":
              stringBuf += "\b";
              break;
            case "f":
              stringBuf += "\f";
              break;
            case "n":
              stringBuf += "\n";
              break;
            case "r":
              stringBuf += "\r";
              break;
            case "t":
              stringBuf += "\t";
              break;
            case "u":
              unicodeHex = "";
              break;
            default:
              stringBuf += ch;
              break;
          }
          continue;
        }
        if (ch === "\\") {
          escapeNext = true;
          continue;
        }
        if (ch === '"') {
          inString = false;
          if (mode === "in_array" && inArrayString) {
            currentArray.push(stringBuf);
            inArrayString = false;
          } else if (mode === "outside" && expectingKey) {
            currentKey = stringBuf;
            mode = "expect_colon";
            expectingKey = false;
          }
          stringBuf = "";
          continue;
        }
        stringBuf += ch;
        continue;
      }

      if (mode === "outside") {
        if (ch === '"') {
          inString = true;
          stringBuf = "";
          expectingKey = true;
        }
        continue;
      }

      if (mode === "expect_colon") {
        if (ch === ":") {
          mode = "expect_array";
        } else if (!/\s/.test(ch)) {
          mode = "outside";
          expectingKey = true;
        }
        continue;
      }

      if (mode === "expect_array") {
        if (ch === "[") {
          mode = "in_array";
          currentArray = [];
        } else if (!/\s/.test(ch)) {
          mode = "outside";
          expectingKey = true;
        }
        continue;
      }

      if (mode === "in_array") {
        if (ch === '"') {
          inString = true;
          inArrayString = true;
          stringBuf = "";
        } else if (ch === "]") {
          mode = "outside";
          expectingKey = true;
          if (currentKey === "Filmliste" && !state.headerParsed) {
            const headerTs = parseFilmlisteHeaderDate(currentArray[0] ?? "");
            if (headerTs !== null) {
              state.catalogueUpdatedAt = headerTs;
              state.headerParsed = true;
            }
          } else if (currentKey === "X") {
            try {
              const entry = parseFilmlisteRow(currentArray, state, minDurationSeconds, stats);
              if (entry) yield entry;
            } catch {
              stats.skippedMalformedRows++;
            }
          }
          currentArray = [];
          currentKey = "";
        }
        // Commas, whitespace, or unexpected tokens inside malformed arrays are skipped cleanly.
      }
    }
  };

  for await (const chunk of chunks) {
    yield* processText(decodeChunk(chunk));
  }
  const trailing = decoder.decode();
  if (trailing) {
    yield* processText(trailing);
  }
}

/**
 * Stream an `.xz` compressed Filmliste through a bounded `xz -dc` child process
 * (`owned-process.ts`) directly into the streaming JSON parser with flat Node heap.
 */
export async function* parseFilmlisteXzStream(
  compressedInput: Readable | AsyncIterable<Uint8Array | Buffer>,
  options: FilmlisteParserOptions & {
    signal?: AbortSignal;
    timeoutMs?: number;
    maxDecompressedBytes?: number;
  } = {}
): AsyncGenerator<CatalogueEntry> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DECOMPRESS_TIMEOUT_MS;
  const maxBytes = options.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  if (options.signal?.aborted) controller.abort();

  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();

  const child = spawn("xz", ["-dc"], {
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    env: buildSafeChildEnv(),
  });
  const owned = bindOwnedProcessAbort(child, controller.signal);

  let stderrBuf = "";
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrBuf.length < 1024) stderrBuf += chunk.toString("utf8");
  });

  const exitPromise = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal) reject(new Error(`xz terminated by signal ${signal}`));
      else resolve(code ?? 1);
    });
  });
  // Attach a no-op rejection handler so early consumer aborts (generator.return() -> finally)
  // never surface SIGPIPE/termination as a Node unhandledRejection before finally drains it.
  exitPromise.catch(() => {});

  // Pipe compressed input into xz stdin without unhandled EPIPE crashes.
  let pipeError: unknown = null;
  child.stdin.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") pipeError = err;
  });

  const waitForDrainOrStop = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (controller.signal.aborted || child.stdin.destroyed || child.stdin.closed) {
        resolve();
        return;
      }
      const finish = () => {
        child.stdin.off("drain", finish);
        child.stdin.off("close", finish);
        child.stdin.off("error", finish);
        controller.signal.removeEventListener("abort", finish);
        resolve();
      };
      child.stdin.once("drain", finish);
      child.stdin.once("close", finish);
      child.stdin.once("error", finish);
      controller.signal.addEventListener("abort", finish, { once: true });
    });

  const feedPromise = (async () => {
    try {
      for await (const chunk of compressedInput) {
        if (controller.signal.aborted || child.stdin.destroyed) break;
        if (!child.stdin.write(chunk)) {
          await waitForDrainOrStop();
        }
      }
      if (!child.stdin.destroyed) child.stdin.end();
    } catch (error) {
      pipeError = error;
      child.stdin.destroy();
      owned.terminate();
    } finally {
      if (
        controller.signal.aborted &&
        compressedInput instanceof Readable &&
        !compressedInput.destroyed
      ) {
        compressedInput.destroy();
      }
    }
  })();

  let decompressedBytes = 0;
  async function* boundedStdout(): AsyncGenerator<Buffer> {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      decompressedBytes += chunk.byteLength;
      if (decompressedBytes > maxBytes) {
        owned.terminate();
        throw new Error(`Decompressed Filmliste exceeded limit (${maxBytes} bytes)`);
      }
      yield chunk;
    }
  }

  let completed = false;
  try {
    yield* parseFilmlisteJsonStream(boundedStdout(), options);
    await feedPromise;
    const exitCode = await exitPromise;
    if (pipeError) throw pipeError;
    if (exitCode !== 0) {
      logger.warn("Catalogue", "xz decompression exited non-zero", {
        exitCode,
        stderr: stderrBuf.trim().slice(0, 200),
      });
      throw new Error(`xz decompression failed with exit code ${exitCode}`);
    }
    completed = true;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
    if (!completed) {
      // Runs on both internal errors and external generator.return() (consumer throw/break),
      // ensuring xz and its pipes terminate cleanly with zero unhandledRejection or child leak.
      controller.abort();
      child.stdin.destroy();
      child.stdout.destroy();
      owned.terminate();
      await feedPromise.catch(() => {});
      await exitPromise.catch(() => {});
    }
    owned.dispose();
  }
}
