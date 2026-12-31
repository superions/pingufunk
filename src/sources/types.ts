import type { HttpRequestBudget } from "@/lib/fetch-retry";
import type { SourceAvailability } from "@/lib/content-dates";
import type { WritableSettingKey } from "@/lib/settings-schema";
import type { ApiResultItem } from "@/types";
import type {
  SourceAudioEvidence,
  SourceAudioKind,
  SourceAudioTrack,
  SourceMediaCodecs,
  SourceSubtitleFormat,
  SourceSubtitleTrack,
} from "@/types/source-media";

export type {
  SourceAudioEvidence,
  SourceAudioKind,
  SourceAudioTrack,
  SourceMediaCodecs,
  SourceSubtitleFormat,
  SourceSubtitleTrack,
};

export const SOURCE_MODULE_IDS = [
  "ard",
  "zdf",
  "arte",
  "srf",
  "orf",
  "kika",
  "phoenix",
  "youtube",
  "generic",
] as const;

export type SourceModuleId = (typeof SOURCE_MODULE_IDS)[number];

/** Client-safe display names kept in 1:1 parity with each built-in `SourceModule.displayName`. */
export const SOURCE_MODULE_DISPLAY_NAMES: Readonly<Record<SourceModuleId, string>> = {
  ard: "ARD",
  zdf: "ZDF",
  arte: "ARTE",
  srf: "SRF",
  orf: "ORF",
  kika: "KiKA",
  phoenix: "Phoenix",
  youtube: "YouTube",
  generic: "Generic",
};

export interface SourceEnrichmentProfile {
  readonly timeoutMs: number;
  readonly maxConcurrency: number;
  readonly fallbackToGeneric: boolean;
  readonly warmupLane: "http" | "subprocess";
}

export const DEFAULT_HTTP_ENRICHMENT_PROFILE: SourceEnrichmentProfile = {
  timeoutMs: 4_000,
  maxConcurrency: 5,
  fallbackToGeneric: true,
  warmupLane: "http",
};

export const DEFAULT_SUBPROCESS_ENRICHMENT_PROFILE: SourceEnrichmentProfile = {
  timeoutMs: 10_000,
  maxConcurrency: 2,
  fallbackToGeneric: false,
  warmupLane: "subprocess",
};

interface SourceProviderCard {
  readonly id: string;
  readonly name: string;
  readonly country: "DE" | "CH" | "AT" | "INT";
  readonly order?: number;
  readonly capabilities: {
    readonly supportsHls: boolean;
    readonly supportsDirectDownload: boolean;
    readonly requiresProxy: boolean;
    readonly hasOfficialApi: boolean;
  };
}

/** Runtime guard validating arbitrary input against the canonical broadcaster module list. */
export function isSourceModuleId(value: string): value is SourceModuleId {
  return (SOURCE_MODULE_IDS as readonly string[]).includes(value);
}

/**
 * Infer a direct downloadable subtitle format from its URL and optional broadcaster
 * format/kind hint (`webvtt`, `ebutt`, `ttml`, `srt`). Never returns `"hls"`.
 */
export function inferDirectSubtitleFormat(
  url: string,
  formatHint?: string | null
): Exclude<SourceSubtitleFormat, "hls"> {
  const hint = (formatHint ?? "").trim().toLowerCase();
  if (hint.includes("vtt")) return "vtt";
  if (hint.includes("ebutt") || hint.includes("ttml")) return "ttml";
  if (hint.includes("srt")) return "srt";

  const lowerUrl = url.toLowerCase();
  if (lowerUrl.includes(".vtt")) return "vtt";
  if (lowerUrl.includes(".srt")) return "srt";
  if (lowerUrl.includes("ttml")) return "ttml";
  return "xml";
}

interface SourceDimension {
  url: string;
  width: number;
  height: number;
}

export type SourceEnrichmentStatus = "ok" | "unavailable" | "fsk_time_gated" | "error";

export interface SourceFacts {
  sourceModule: SourceModuleId;
  audioLanguage: string | null;
  subtitleLanguage?: string | null;
  subtitleLanguages?: string[];
  subtitleTracks?: SourceSubtitleTrack[];
  audioTracks?: SourceAudioTrack[];
  mediaCodecs?: SourceMediaCodecs;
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
  verifiedProviderItemId?: { sourceModule: SourceModuleId; id: string };
  /** Canonical live media URL when a stale Filmliste URL was resolved via official source API. */
  resolvedUrl?: string;
  /** Primary broadcaster module that fell back to generic probing (bounds self-healing retries). */
  fallbackFrom?: SourceModuleId;
  extraJson?: string | null;
  status: SourceEnrichmentStatus;
}

export interface SourceEnrichmentContext {
  budget?: HttpRequestBudget;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Optional sink allowing multi-slot `enrichRenditions()` to distinguish `fsk_time_gated` from permanent `unavailable`. */
  onUnavailableReason?: (status: "unavailable" | "fsk_time_gated") => void;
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
    kind?: SourceAudioKind;
  };
  additionalAudioTracks?: Array<{
    url: string;
    language: string;
    title?: string;
    kind?: SourceAudioKind;
  }>;
  subtitleTracks?: SourceSubtitleTrack[];
}

interface SourceProviderStatus {
  enabled: boolean;
  healthy: boolean;
  message?: string;
}

export interface SourceModule {
  readonly id: SourceModuleId;
  readonly displayName: string;
  readonly name: string;
  readonly description: string;
  readonly supportsStreaming?: boolean;
  readonly enrichmentProfile: SourceEnrichmentProfile;
  readonly enabledSettingKey?: WritableSettingKey;
  readonly providerCard?: SourceProviderCard;
  readonly canaryChannels?: readonly string[];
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
