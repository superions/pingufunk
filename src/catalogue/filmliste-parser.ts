import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { bindOwnedProcessAbort, buildSafeChildEnv } from "@/lib/owned-process";
import { logger } from "@/lib/logger";
import type { CatalogueEntry } from "./types";
import {
  normalizeEpochInt32,
  parseFilmlisteDuration,
  parseFilmlisteHeaderDate,
  parseFilmlisteRow,
  resolveCompactFilmlisteUrl,
  type FilmlisteParserOptions,
  type FilmlisteParseStats,
} from "./filmliste-row";

export {
  parseFilmlisteDuration,
  parseFilmlisteHeaderDate,
  resolveCompactFilmlisteUrl,
  type FilmlisteParserOptions,
  type FilmlisteParseStats,
};

const MAX_DECOMPRESSED_BYTES = 1024 * 1024 * 1024; // 1 GiB safety ceiling
const DEFAULT_DECOMPRESS_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Incremental streaming parser for MediathekView's official Filmliste JSON format.
 * Reads UTF-8 chunks with O(1) memory (never materializes the 350 MB JSON tree in heap),
 * prefers the header UTC timestamp (`Filmliste[1]`), resolves inherited channel/topic fields
 * and compact URL prefixes, captures `Geo` (col 18), isolates malformed single rows, and
 * filters entries shorter than minDurationSeconds.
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
            // Filmliste[1] is the canonical UTC timestamp; Filmliste[0] is Europe/Berlin local fallback.
            const headerTs =
              parseFilmlisteHeaderDate(currentArray[1] ?? "", "utc") ??
              parseFilmlisteHeaderDate(currentArray[0] ?? "", "europe-berlin");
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
