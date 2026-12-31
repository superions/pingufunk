import * as fs from "node:fs/promises";
import path from "node:path";
import { normalizeLanguageIso639_2 } from "@/lib/languages";
import type { JobSpec } from "@/lib/job-spec";
import { logger } from "@/lib/logger";
import { readBoundedProcess } from "./bounded-process";
import { getFfprobePath } from "./tool-paths";
import type { WorkerLease } from "./worker-lease";

/**
 * Losslessly tag a single audio track using the frozen `JobSpec.audioLanguage` (e.g. `de` -> `deu`,
 * `fr` -> `fra`) whenever the container track is missing or mismatched. Never performs a second live
 * broadcaster API re-check after download and never gates completion.
 */
export async function correctAudioLanguage(
  file: string,
  jobDirectory: string,
  _sourceUrl: string,
  spec: JobSpec | null,
  lease: WorkerLease,
  signal: AbortSignal = lease.signal
): Promise<void> {
  const targetLanguage = spec?.audioLanguage ? normalizeLanguageIso639_2(spec.audioLanguage) : null;
  if (!targetLanguage || targetLanguage === "mul") return;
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
  if (language && normalizeLanguageIso639_2(language) === targetLanguage) return;

  let temporary: string | undefined;
  try {
    lease.checkTransfer();
    temporary = await fs.mkdtemp(path.join(jobDirectory, ".audio-language-"));
    const output = path.join(temporary, "media" + path.extname(file));
    const { correctAudioTrackLanguage } = await import("@/transports/ffmpeg");
    await correctAudioTrackLanguage(file, output, targetLanguage, signal);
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
