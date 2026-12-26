import path from "node:path";
import * as fs from "node:fs/promises";
import { isStreamingUrl } from "@/lib/stream-url";
import { youtubeWatchUrl, rejectUntypedYoutubeUrl } from "@/lib/youtube-source";
import { readPersistedJobSpec, type JobSpec } from "@/lib/job-spec";
import { safeFileExtension } from "@/lib/download-paths";
import { SourceDownloadError } from "@/lib/download-failure";
import { DOWNLOAD_TRANSPORT_META, type WritableSettingKey } from "@/lib/settings-schema";
import type {
  JobTransport,
  SourceDownloadAdapter,
  SourceDownloadArtifact,
  SourceDownloadContext,
  SourceDownloadReference,
} from "@/types/provider";
import { mp4DownloadAdapter } from "./mp4";
import { hlsDownloadAdapter } from "./hls";
import { youtubeDownloadAdapter } from "./youtube";

interface TransportDescriptor {
  readonly id: JobTransport;
  readonly label: string;
  readonly parallelSettingKey: WritableSettingKey;
  readonly adapter: SourceDownloadAdapter;
  readonly supportsCatalogueMetadata: boolean;
  readonly supportsProgrammeRevalidation: boolean;
}

const TRANSPORT_ADAPTERS: Record<
  JobTransport,
  Pick<
    TransportDescriptor,
    "adapter" | "supportsCatalogueMetadata" | "supportsProgrammeRevalidation"
  >
> = {
  mp4: {
    adapter: mp4DownloadAdapter,
    supportsCatalogueMetadata: true,
    supportsProgrammeRevalidation: true,
  },
  hls: {
    adapter: hlsDownloadAdapter,
    supportsCatalogueMetadata: true,
    supportsProgrammeRevalidation: true,
  },
  youtube: {
    adapter: youtubeDownloadAdapter,
    supportsCatalogueMetadata: false,
    supportsProgrammeRevalidation: false,
  },
};

/** Declarative composition of all protocol transports (MP4, HLS, YouTube). */
export const TRANSPORT_REGISTRY: Readonly<Record<JobTransport, TransportDescriptor>> =
  Object.fromEntries(
    DOWNLOAD_TRANSPORT_META.map((meta) => [
      meta.id,
      {
        ...meta,
        ...TRANSPORT_ADAPTERS[meta.id],
      },
    ])
  ) as Record<JobTransport, TransportDescriptor>;

export function getTransportDescriptor(family: JobTransport): TransportDescriptor {
  return TRANSPORT_REGISTRY[family];
}

/** Each registered transport owns an independent FIFO lane with configurable capacity. */
export const downloadSourceFamilies: readonly JobTransport[] = DOWNLOAD_TRANSPORT_META.map(
  (meta) => meta.id
);

export function downloadWorkerFamily(url: string, persisted: string | null): JobTransport {
  try {
    return downloadSource(url, readPersistedJobSpec(persisted, url)).family;
  } catch {
    return "mp4";
  }
}

/** JobSpec transport selects the MP4/HLS/YouTube lane; legacy URLs retain URL-based dispatch. */
export function downloadSource(url: string, spec: JobSpec | null): SourceDownloadReference {
  const source = spec?.youtubeRef;
  if (!source) {
    rejectUntypedYoutubeUrl(url);
    const isHls = spec?.transport === "hls" || isStreamingUrl(url);
    return { family: isHls ? "hls" : "mp4", url };
  }
  if (url !== youtubeWatchUrl(source)) throw new SourceDownloadError("Source reference mismatch");
  return source;
}

/** Dispatch by explicit transport family and verify returned staging ownership before postprocessing. */
export async function transferSource(
  source: SourceDownloadReference,
  context: SourceDownloadContext
): Promise<SourceDownloadArtifact> {
  const descriptor = TRANSPORT_REGISTRY[source.family];
  if (!descriptor) throw new SourceDownloadError("Unsupported download source");
  if (
    !context.filename ||
    [".", ".."].includes(context.filename) ||
    /[\\/\x00-\x1f\x7f]/.test(context.filename)
  )
    throw new SourceDownloadError("Invalid staging filename");
  context.signal.throwIfAborted();
  const artifact = await descriptor.adapter.transfer(source, context);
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
