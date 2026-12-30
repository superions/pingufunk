import type { RequestBudgetLike } from "./budget";
import type { ApiResultItem, TvdbData } from "./index";
import type {
  MediathekProgrammeMatch,
  SourceSubtitleTrack,
  YoutubeSourceReference,
} from "./source-media";

export interface ContentQueryField {
  fields: string[];
  query: string;
}

export interface ContentSearchOptions {
  /** Worker-owned cancellation also bounds fresh programme revalidation. */
  signal?: AbortSignal;
  mediaType?: "all" | "movie" | "series";
  sortBy?: string;
  sortOrder?: "asc" | "desc";
  future?: boolean;
  offset?: number;
  deadlineAt?: number;
  requestBudget?: RequestBudgetLike;
  /** Verified metadata owner; shared-topic ARTE editions are resolved before language selection. */
  arteSeries?: TvdbData;
  /** Internal catalogue owner must resolve verified editions before final selection. */
  deferLanguageSelection?: boolean;
  /** Supplemental RSS owners may bound raw pages to protect the shared primary budget. */
  maxCandidatePages?: number;
}

export type SearchProviderId = "mediathekview" | "orf" | "srf" | "youtube";

/** Dependency-injected content search callback so Pillar 4 `matching` stays below `orchestration`. */
export type ContentSearchFn = (
  queries: ContentQueryField[],
  size: number,
  options?: ContentSearchOptions
) => Promise<ApiResultItem[] | null>;

export interface ContentSearchWindow {
  items: ApiResultItem[];
  /** Successful bounded retrieval is not a claim that the complete catalogue was searched. */
  coverage: {
    complete: boolean;
    /** Optional-source failure never erases a successfully retrieved required base. */
    baseComplete?: boolean;
    candidateWindowLimited: boolean;
    sources: Array<{
      providerId: SearchProviderId;
      state: "complete" | "failed" | "disabled";
      candidateCount: number;
    }>;
  };
}

/** Source modules own retrieval; the coordinator owns shared policy and consumers. */
export interface ContentSearchAdapter {
  readonly cacheSettingKeys: readonly string[];
  readonly providerIds: readonly SearchProviderId[];
  readonly rssWindowAttempts: number;
  providerForItem(item: ApiResultItem): SearchProviderId;
  searchWindow(
    queries: ContentQueryField[],
    size: number,
    options: ContentSearchOptions,
    providerId?: SearchProviderId
  ): Promise<ContentSearchWindow>;
}

/** Existing persisted jobs have a Mediathek URL, not an inferred YouTube extractor target. */
export type SourceDownloadReference =
  { family: "mp4" | "hls"; url: string } | YoutubeSourceReference;

export type JobTransport = "mp4" | "hls" | "youtube";

export type JobProgrammeBinding = MediathekProgrammeMatch & {
  /** Stable hash of the admitted rendition URL for programme revalidation. */
  renditionIdentity?: string;
  /** Admitted source duration in seconds (optional; checked when present). */
  sourceDurationSeconds?: number;
  /** Admitted metadata total duration in seconds (optional; checked when present). */
  metadataDurationSeconds?: number;
  /** Admitted tolerance percentage (optional). */
  tolerancePercent?: number;
};

export interface JobSpec {
  schema: "job_spec_v1";
  transport: JobTransport;
  audioLanguage?: string | null;
  youtubeRef?: YoutubeSourceReference;
  programmeBinding?: JobProgrammeBinding;
}

/** Staged local SRT subtitle track ready for FFmpeg MKV muxing or MP4 sidecar delivery. */
export interface StagedSubtitleTrack {
  path: string;
  language: string;
  hearingImpaired: boolean;
  forced: boolean;
  label?: string;
}

export interface MediaChapterMarker {
  startMs: number;
  endMs: number;
  title: string;
}

/** Lossless container tags written in the same `-c copy` FFmpeg pass (MKV and MP4). */
export interface MkvContainerMetadata {
  title?: string;
  show?: string;
  season?: number;
  episode?: number;
  episodeTitle?: string;
  /** ISO date (`YYYY-MM-DD`). */
  date?: string;
  broadcaster?: string;
  description?: string;
  /** Optional HTTPS artwork URL resolved by source metadata (downloaded only when opt-in). */
  thumbnailUrl?: string;
  /** Optional chapter markers resolved by source metadata. */
  chapters?: MediaChapterMarker[];
  /** Locally staged verified cover image file path (populated by server worker only). */
  coverArtPath?: string;
  /** Verified cover image MIME type (`image/jpeg` | `image/png` | `image/webp`). */
  coverArtMimeType?: "image/jpeg" | "image/png" | "image/webp";
  /** Locally staged FFMETADATA1 chapters file path (populated by server worker only). */
  chaptersFilePath?: string;
}

/** The worker owns directories, policy and persistence; source modules only transfer bytes. */
export interface SourceDownloadContext {
  stagingDirectory: string;
  filename: string;
  /** Read once when needed: streams before transfer, direct files before postprocessing. */
  getContainer: () => Promise<"mkv" | "mp4">;
  expectations: JobSpec | null;
  mkvMetadata?: MkvContainerMetadata;
  /** Worker-injected disk-space reservation callback (keeps transports decoupled from server). */
  reserveDiskSpace?: (expectedBytes: number, multiplier?: number) => Promise<void>;
  /** Keep & validate partial staging bytes + `.resume.json` across retries/restarts. */
  resumeAcrossRestarts?: boolean;
  /** Optional phase transition hook so HLS/YouTube muxing transitions DB status to `converting`. */
  onPhaseChange?: (phase: "downloading" | "converting") => Promise<void> | void;
  signal: AbortSignal;
  onProgress: (
    percent: number,
    downloadedBytes: number,
    totalBytes: number,
    speed: number
  ) => Promise<void>;
}

export interface SourceDownloadArtifact {
  path: string;
  /** Selected output suffix, not a replacement for the common physical media probe. */
  extension: string;
  /** Freshly resolved subtitle tracks returned from transports (keeps `transports -> server` at 0). */
  subtitleTracks?: SourceSubtitleTrack[];
  /** Optional container metadata hints resolved during transfer (e.g. YouTube description/date/chapters). */
  metadataPatch?: Partial<MkvContainerMetadata>;
}

export interface SourceDownloadAdapter {
  transfer(
    source: SourceDownloadReference,
    context: SourceDownloadContext
  ): Promise<SourceDownloadArtifact>;
}
