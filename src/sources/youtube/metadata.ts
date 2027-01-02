import { spawn } from "child_process";
import * as fs from "fs/promises";
import { bindOwnedProcessAbort, buildSafeChildEnv } from "@/lib/owned-process";
import { buildBaseYtdlpArgs, getConfiguredYtdlpPath, getYtdlpProxyUrl } from "@/lib/ytdlp-binary";
import { withEphemeralYoutubeCookiesFile } from "@/lib/ytdlp-cookies";
import { buildYtdlpProxySpawn } from "@/lib/proxy-routing";
import { youtubeInput, type YoutubeInput } from "@/lib/youtube-catalogue";

export class YoutubeMetadataError extends Error {
  readonly reason: "runtime" | "timeout" | "overflow" | "process" | "invalid" | "cancelled";

  constructor(reason: "runtime" | "timeout" | "overflow" | "process" | "invalid" | "cancelled") {
    super(
      {
        runtime: "yt-dlp ist nicht vorhanden oder der konfigurierte Pfad ist nicht erreichbar.",
        timeout: "YouTube-Metadatenabruf wegen Zeitlimit beendet.",
        overflow: "YouTube-Metadatenantwort überschreitet 8 MiB.",
        process: "YouTube-Metadatenprozess fehlgeschlagen.",
        invalid: "YouTube-Metadaten sind unvollständig, ungültig oder widersprüchlich.",
        cancelled: "YouTube-Metadatenabruf abgebrochen.",
      }[reason]
    );
    this.reason = reason;
  }
}

/** Metadata only. No runtime installation, config/plugins, retries or media output. */
export async function readYoutubeMetadata(
  input: YoutubeInput,
  offset: number,
  signal: AbortSignal,
  confirmUnavailable = false,
  detail = false
): Promise<unknown> {
  const canonical = youtubeInput(input.url);
  if (
    canonical.kind !== input.kind ||
    canonical.id !== input.id ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= 1000 ||
    offset % 100 !== 0
  )
    throw new YoutubeMetadataError("invalid");
  signal.throwIfAborted();
  const executable = await getConfiguredYtdlpPath();
  try {
    await fs.access(executable);
  } catch {
    throw new YoutubeMetadataError("runtime");
  }
  const args = [
    ...buildBaseYtdlpArgs(),
    "--simulate",
    "--skip-download",
    ...(detail ? ["--no-playlist"] : ["--flat-playlist"]),
    "--dump-single-json",
    "--extractor-args",
    "youtube:lang=de",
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
    String(offset + 100),
  ];
  const proxy = await getYtdlpProxyUrl("youtube");
  const proxySpawn = buildYtdlpProxySpawn(proxy);
  signal.throwIfAborted();
  return withEphemeralYoutubeCookiesFile((cookiesPath) => {
    signal.throwIfAborted();
    const spawnArgs = [
      ...args,
      ...(cookiesPath ? ["--cookies", cookiesPath] : []),
      ...proxySpawn.args,
      "--",
      input.url,
    ];
    return new Promise((resolve, reject) => {
      const child = spawn(executable, spawnArgs, {
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...buildSafeChildEnv(), ...proxySpawn.env },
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
        if (!confirmUnavailable || errorBytes >= 65536) return;
        const retained = chunk.subarray(0, 65536 - errorBytes);
        errors.push(retained);
        errorBytes += retained.length;
      });
      child.once("error", () => {
        clearTimeout(timer);
        owned.dispose();
        reject(new YoutubeMetadataError("process"));
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        owned.dispose();
        if (signal.aborted) return reject(new YoutubeMetadataError("cancelled"));
        if (failure) return reject(failure);
        if (code !== 0) {
          if (confirmUnavailable && input.kind === "movie") {
            const prefix = `ERROR: [youtube] ${input.id}: `;
            const diagnostic = Buffer.concat(errors)
              .toString("utf8")
              .split(/\r?\n/)
              .find((line) => line.startsWith(prefix))
              ?.slice(prefix.length);
            if (
              diagnostic &&
              /^(?:Private video(?:\.|$)|Privates Video(?:\.|$)|Video unavailable\b|Video nicht verfügbar\b)/.test(
                diagnostic
              )
            )
              return resolve({ id: input.id, availability: "unavailable" });
          }
          return reject(new YoutubeMetadataError("process"));
        }
        try {
          resolve(
            JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))
          );
        } catch {
          reject(new YoutubeMetadataError("invalid"));
        }
      });
    });
  });
}

/** Detail evidence uses the same owned, bounded primitive without a playlist scan. */
export function readYoutubeMediaMetadata(videoId: string, signal: AbortSignal): Promise<unknown> {
  return readYoutubeMetadata(youtubeInput(videoId), 0, signal, false, true);
}
