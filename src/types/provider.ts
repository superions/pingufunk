import type { RequestBudgetLike } from "./budget";
import type { ApiResultItem, TvdbData } from "./index";
import type {
  ContentDates,
  MediathekProgrammeMatch,
  SourceAvailability,
  YoutubeSourceReference,
} from "./source-media";

/**
 * Content Provider Types
 *
 * Defines the interface for content providers (MediathekView, SRF, ORF, etc.)
 */

/**
 * Supported countries for content providers
 */
export type ProviderCountry = "DE" | "CH" | "AT";

/**
 * Content item from a provider search result
 */
export interface ProviderContentItem {
  /** Unique identifier for this item (provider-specific) */
  id: string;
  /** Provider that returned this item */
  providerId: string;
  /** Broadcasting channel (e.g., "ARD", "ZDF", "SRF", "ORF") */
  channel: string;
  /** Topic/Show name */
  topic: string;
  /** Episode/Item title */
  title: string;
  /** Description text */
  description: string;
  /** Legacy provider sort/ID timestamp; not authoritative availability or film production year. */
  timestamp: number;
  contentDates?: ContentDates;
  sourceAvailability?: SourceAvailability;
  /** Explicit production-year metadata only; never derived from timestamp. */
  productionYear?: number;
  /** Duration in seconds */
  duration: number;
  /** File size in bytes (0 if unknown) */
  size: number;
  /** Only set from provider metadata that explicitly identifies the audio track language. */
  audioLanguage?: string | null;
  subtitleLanguage?: string | null;
  originalVersion?: boolean;
  audioDescription?: boolean;
  signLanguage?: boolean;
  clearSpeech?: boolean;
  /** Optional subtitle resource; never proof of the video's audio language. */
  subtitleUrl?: string;
  /** Trusted adapter facts remain bound to their exact rendition, never a slot label. */
  sourceAudioEvidence?: ApiResultItem["sourceAudioEvidence"];
  sourceVideoDimensions?: ApiResultItem["sourceVideoDimensions"];
  sourceRef?: ApiResultItem["sourceRef"];
  sourceRenditions?: ApiResultItem["sourceRenditions"];
  /** URL to the website page for this content */
  websiteUrl: string;
  /** Available video URLs by quality */
  videoUrls: ProviderVideoUrls;
}

/**
 * Video URLs by quality level
 */
export interface ProviderVideoUrls {
  /** Standard quality video URL */
  standard: string;
  /** Low quality video URL (optional) */
  low?: string;
  /** High/HD quality video URL (optional) */
  high?: string;
}

/**
 * Search query parameters for providers
 */
export interface ProviderSearchQuery {
  requestBudget?: RequestBudgetLike;
  deadlineAt?: number;
  /** Search text */
  query: string;
  /** Maximum number of results to return */
  limit?: number;
  /** Content type filter */
  type?: "all" | "movie" | "series";
}

/**
 * Download information for a content item
 */
export interface ProviderDownloadInfo {
  /** Legacy byte URL; empty when an explicit typed source reference is required. */
  url: string;
  sourceRef?: SourceDownloadReference;
  /** Whether this is an HLS stream */
  isHls: boolean;
  /** Suggested filename */
  filename: string;
  /** Expected file size in bytes (0 if unknown) */
  expectedSize: number;
  /** Quality label (e.g., "720p", "1080p") */
  quality: string;
}

/**
 * Provider capabilities
 */
export interface ProviderCapabilities {
  /** Whether the provider supports HLS streams */
  supportsHls: boolean;
  /** Whether the provider supports direct downloads */
  supportsDirectDownload: boolean;
  /** Whether the provider requires a proxy for access */
  requiresProxy: boolean;
  /** Whether the provider has an official API */
  hasOfficialApi: boolean;
}

/**
 * Provider status information
 */
export interface ProviderStatus {
  /** Whether the provider is available/healthy */
  available: boolean;
  /** Last successful check timestamp */
  lastCheck: number;
  /** Error message if not available */
  error?: string;
}

/**
 * Content Provider interface
 *
 * All content providers must implement this interface
 */
export interface ContentProvider {
  /** Unique provider identifier */
  readonly id: string;
  /** Human-readable provider name */
  readonly name: string;
  /** Country code for this provider */
  readonly country: ProviderCountry;
  /** Provider capabilities */
  readonly capabilities: ProviderCapabilities;

  /**
   * Initialize the provider
   * Called once when the provider is registered
   */
  initialize(): Promise<void>;

  /**
   * Search for content
   * @param query Search parameters
   * @returns Array of content items matching the query
   */
  search(query: ProviderSearchQuery): Promise<ProviderContentItem[]>;

  /**
   * Get download information for a content item
   * @param item Content item to get download info for
   * @param preferredQuality Preferred quality level
   * @returns Download information
   */
  getDownloadInfo(
    item: ProviderContentItem,
    preferredQuality?: "low" | "standard" | "high"
  ): Promise<ProviderDownloadInfo>;

  /**
   * Check if the provider is available
   * @returns Provider status
   */
  checkStatus(): Promise<ProviderStatus>;

  /**
   * Whether this provider is enabled
   */
  isEnabled(): Promise<boolean>;
}

/**
 * Provider configuration stored in settings
 */
export interface ProviderConfig {
  /** Provider ID */
  providerId: string;
  /** Whether the provider is enabled */
  enabled: boolean;
  /** Provider-specific settings */
  settings?: Record<string, string>;
}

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
    hlsEnabled: boolean,
    providerId?: SearchProviderId
  ): Promise<ContentSearchWindow>;
}

/** Existing persisted jobs have a Mediathek URL, not an inferred YouTube extractor target. */
export type SourceDownloadReference =
  { family: "mediathek" | "hls"; url: string } | YoutubeSourceReference;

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

/** Lossless container tags written in the same `-c copy` FFmpeg pass. */
export interface MkvContainerMetadata {
  title?: string;
  /** ISO date (`YYYY-MM-DD`). */
  date?: string;
  broadcaster?: string;
}

/** The worker owns directories, policy and persistence; source modules only transfer bytes. */
export interface SourceDownloadContext {
  stagingDirectory: string;
  filename: string;
  /** Read once when needed: streams before transfer, direct files before postprocessing. */
  getContainer: () => Promise<"mkv" | "mp4">;
  expectations: JobSpec | null;
  mkvMetadata?: MkvContainerMetadata;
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
}

export interface SourceDownloadAdapter {
  transfer(
    source: SourceDownloadReference,
    context: SourceDownloadContext
  ): Promise<SourceDownloadArtifact>;
}
