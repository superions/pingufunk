import path from "node:path";
import * as fs from "node:fs/promises";
import { isStreamingUrl } from "@/lib/stream-url";
import { youtubeWatchUrl, rejectUntypedYoutubeUrl } from "@/lib/youtube-source";
import { readPersistedJobSpec, type JobSpec } from "@/lib/job-spec";
import { safeFileExtension } from "@/lib/download-paths";
import { SourceDownloadError } from "@/server/download-failure";
import type {
  SourceDownloadAdapter,
  SourceDownloadArtifact,
  SourceDownloadContext,
  SourceDownloadReference,
} from "@/types/provider";
import { mediathekDownloadAdapter } from "./mp4";
import { hlsDownloadAdapter } from "./hls";
import { youtubeDownloadAdapter } from "./youtube";

// Fixed composition of protocol transports (MP4, HLS, YouTube).
const adapters: ReadonlyMap<string, SourceDownloadAdapter> = new Map([
  ["mediathek", mediathekDownloadAdapter],
  ["hls", hlsDownloadAdapter],
  ["youtube", youtubeDownloadAdapter],
]);

/** Each registered transport owns an independent FIFO lane with configurable capacity. */
export const downloadSourceFamilies = [...adapters.keys()];

export function downloadWorkerFamily(url: string, persisted: string | null): string {
  try {
    return downloadSource(url, readPersistedJobSpec(persisted, url)).family;
  } catch {
    return "mediathek";
  }
}

/** JobSpec transport selects the MP4/HLS/YouTube lane; legacy URLs retain URL-based dispatch. */
export function downloadSource(url: string, spec: JobSpec | null): SourceDownloadReference {
  const source = spec?.youtubeRef;
  if (!source) {
    rejectUntypedYoutubeUrl(url);
    const isHls = spec?.transport === "hls" || isStreamingUrl(url);
    return { family: isHls ? "hls" : "mediathek", url };
  }
  if (url !== youtubeWatchUrl(source)) throw new SourceDownloadError("Source reference mismatch");
  return source;
}

/** Dispatch by explicit transport family and verify returned staging ownership before postprocessing. */
export async function transferSource(
  source: SourceDownloadReference,
  context: SourceDownloadContext
): Promise<SourceDownloadArtifact> {
  const adapter = adapters.get(source.family);
  if (!adapter) throw new SourceDownloadError("Unsupported download source");
  if (
    !context.filename ||
    [".", ".."].includes(context.filename) ||
    /[\\/\x00-\x1f\x7f]/.test(context.filename)
  )
    throw new SourceDownloadError("Invalid staging filename");
  context.signal.throwIfAborted();
  const artifact = await adapter.transfer(source, context);
  context.signal.throwIfAborted();
  if (
    path.dirname(path.resolve(artifact.path)) !== path.resolve(context.stagingDirectory) ||
    safeFileExtension("media" + artifact.extension) !== artifact.extension
  )
    throw new SourceDownloadError("Invalid staged media file");
  const stats = await fs.lstat(artifact.path);
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size <= 0)
    throw new SourceDownloadError("Invalid staged media file");
  return artifact;
}
