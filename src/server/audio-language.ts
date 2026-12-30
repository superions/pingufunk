import * as fs from "node:fs/promises";
import path from "node:path";
import { normalizeLanguageIso639_2 } from "@/lib/languages";
import type { JobSpec } from "@/lib/job-spec";
import { logger } from "@/lib/logger";
import { readBoundedProcess } from "./bounded-process";
import { getFfprobePath } from "./tool-paths";
import type { WorkerLease } from "./worker-lease";

const NON_CONCRETE_ISO2 = new Set(["und", "mul", "zxx"]);

/** Resolve a concrete ISO-639-2/T language code from `JobSpec.audioLanguage` (never `und`/`mul`/`zxx`). */
export function resolveTargetAudioIso2(audioLanguage: string | null | undefined): string | null {
  if (!audioLanguage) return null;
  const iso2 = normalizeLanguageIso639_2(audioLanguage);
  if (!iso2 || NON_CONCRETE_ISO2.has(iso2)) return null;
  return iso2;
}

/**
 * Losslessly tag single-track audio (`und` -> concrete ISO-639-2 such as `deu`, `eng`, `fra`)
 * using the frozen `JobSpec.audioLanguage`. Never performs a second live broadcaster API re-check
 * after download and never gates completion.
 */
export async function correctAudioLanguage(
  file: string,
  jobDirectory: string,
  _sourceUrl: string,
  spec: JobSpec | null,
  lease: WorkerLease,
  signal: AbortSignal = lease.signal
): Promise<void> {
  const targetIso2 = resolveTargetAudioIso2(spec?.audioLanguage);
  if (!targetIso2) return;
  lease.checkTransfer();
  if (signal.aborted) return;
  const probe = getFfprobePath();
  if (!path.isAbsolute(probe)) return;
  const result = await readBoundedProcess(
    probe,
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-select_streams",
      "a",
      "-show_entries",
      "stream_tags=language",
      "-of",
      "json",
      file,
    ],
    10_000
  );
  lease.checkTransfer();
  if (result.state !== "ok") {
    logger.warn("Download", "Audio language tag could not be read");
    return;
  }
  let streams: unknown;
  try {
    streams = JSON.parse(result.output).streams;
  } catch {
    logger.warn("Download", "Audio language tag could not be read");
    return;
  }
  if (!Array.isArray(streams) || streams.length !== 1) return;
  const track = streams[0];
  if (!track || typeof track !== "object" || Array.isArray(track)) return;
  const tags = track.tags;
  if (tags !== undefined && (typeof tags !== "object" || tags === null || Array.isArray(tags)))
    return;
  const language = tags?.language;
  if (language !== undefined && typeof language !== "string") return;
  if (language && normalizeLanguageIso639_2(language) === targetIso2) return;

  let temporary: string | undefined;
  try {
    lease.checkTransfer();
    temporary = await fs.mkdtemp(path.join(jobDirectory, ".audio-language-"));
    const output = path.join(temporary, "media" + path.extname(file));
    const { correctAudioLanguageTag } = await import("@/transports/ffmpeg");
    await correctAudioLanguageTag(file, output, targetIso2, signal);
    lease.checkTransfer();
    if (signal.aborted) return;
    await fs.rename(output, file);
  } catch {
    lease.checkTransfer();
    logger.warn("Download", "Audio language tag could not be updated");
  } finally {
    if (temporary)
      await fs.rm(temporary, { recursive: true, force: true }).catch(() => {
        logger.warn("Download", "Audio language temporary file could not be removed");
      });
  }
}
