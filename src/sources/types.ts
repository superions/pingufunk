import type { HttpRequestBudget } from "@/lib/fetch-retry";
import type { SourceAvailability } from "@/lib/content-dates";
import type { ApiResultItem } from "@/types";
import type {
  SourceAudioEvidence,
  SourceAudioKind,
  SourceAudioTrack,
  SourceSubtitleFormat,
  SourceSubtitleTrack,
} from "@/types/source-media";

export type {
  SourceAudioEvidence,
  SourceAudioKind,
  SourceAudioTrack,
  SourceSubtitleFormat,
  SourceSubtitleTrack,
};

export const SOURCE_MODULE_IDS = [
  "ard",
  "zdf",
  "arte",
  "srf",
  "orf",
  "youtube",
  "generic",
] as const;

export type SourceModuleId = (typeof SOURCE_MODULE_IDS)[number];

/** Runtime guard validating arbitrary input against the canonical broadcaster module list. */
export function isSourceModuleId(value: string): value is SourceModuleId {
  return (SOURCE_MODULE_IDS as readonly string[]).includes(value);
}

export interface SourceDimension {
  url: string;
  width: number;
  height: number;
}

export interface SourceFacts {
  sourceModule: SourceModuleId;
  audioLanguage: string | null;
  subtitleLanguage?: string | null;
  subtitleLanguages?: string[];
  subtitleTracks?: SourceSubtitleTrack[];
  audioTracks?: SourceAudioTrack[];
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  width?: number | null;
  height?: number | null;
  videoDimensions?: SourceDimension[];
  availableUntil?: Date | null;
  sourceAvailability?: SourceAvailability;
  sourceAudioEvidence?: SourceAudioEvidence;
  arteVerifiedVideoId?: string;
  /** Canonical live media URL when a stale Filmliste URL was resolved via official source API. */
  resolvedUrl?: string;
  /** Primary broadcaster module that fell back to generic probing (bounds self-healing retries). */
  fallbackFrom?: SourceModuleId;
  extraJson?: string | null;
  status: "ok" | "unavailable" | "error";
}

export interface SourceEnrichmentContext {
  budget?: HttpRequestBudget;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ResolvedStream {
  videoUrl: string;
  audioUrl?: string;
  language?: string;
  width?: number;
  height?: number;
  originalVersion?: boolean;
  clearSpeech?: boolean;
  secondaryAudio?: {
    url: string;
    language: string;
    title?: string;
  };
  subtitleTracks?: SourceSubtitleTrack[];
}

export interface SourceProviderStatus {
  enabled: boolean;
  healthy: boolean;
  message?: string;
}

export interface SourceModule {
  readonly id: SourceModuleId;
  readonly name: string;
  readonly description: string;
  readonly supportsStreaming?: boolean;
  matches(item: ApiResultItem): boolean;
  enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null>;
  /** Optional multi-rendition expansion (e.g. ARD / ARTE items with separate per-URL facts). */
  enrichRenditions?(
    item: ApiResultItem,
    ctx: SourceEnrichmentContext
  ): Promise<ApiResultItem[] | null>;
  resolveStream?(
    url: string,
    ctx: SourceEnrichmentContext & { maxHeight?: number }
  ): Promise<ResolvedStream | null>;
  isEnabled?(): Promise<boolean>;
  getStatus?(): Promise<SourceProviderStatus>;
}
