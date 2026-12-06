import type { HttpRequestBudget } from "@/lib/fetch-retry";
import type { SourceAvailability } from "@/lib/content-dates";
import type { YoutubeSelection } from "@/lib/youtube-source";
import type { ApiResultItem } from "@/types";

export type SourceAudioEvidence =
  | {
      provider: "ard_media" | "arte_hbbtv" | "zdf_media";
      videoId: string;
      language: string;
      mediaIdentity: string;
    }
  | {
      provider: "youtube";
      videoId: string;
      channelId: string;
      language: string;
      mediaIdentity: string;
      selection: YoutubeSelection;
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

export type SourceSubtitleFormat = "vtt" | "ttml" | "xml" | "srt" | "hls";

export interface SourceSubtitleTrack {
  url: string;
  language: string;
  format: SourceSubtitleFormat;
  hearingImpaired?: boolean;
  forced?: boolean;
  label?: string;
}

export type SourceAudioKind =
  "standard" | "clear-speech" | "audio-description" | "sign-language" | "original";

export interface SourceAudioTrack {
  language: string;
  kind: SourceAudioKind;
  label?: string;
  url?: string;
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
