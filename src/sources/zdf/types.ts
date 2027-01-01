import type { SourceAvailability } from "@/lib/content-dates";
import type { SourceAudioKind, SourceAudioTrack, SourceSubtitleTrack } from "../types";

export type ZdfChannelBrand = "zdf" | "3sat";

export interface ZdfNormalizedWebsite {
  url: string;
  brand: ZdfChannelBrand;
  host: "www.zdf.de" | "www.3sat.de";
  slug: string;
  canonicalId: string | null;
  isLegacyHtml: boolean;
}

export interface ZdfMediaRendition {
  url: string;
  protocol: "mp4" | "hls";
  mimeType: string;
  width: number | null;
  height: number | null;
  bandwidthBps: number | null;
  audioLanguage: string | null;
  audioKind: SourceAudioKind;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  subtitleLanguage: string | null;
}

export interface ZdfDocumentData {
  canonicalId: string | null;
  websiteUrl: string;
  title: string | null;
  durationSeconds: number | null;
  availableFrom: Date | null;
  availableUntil: Date | null;
  geoblocked: boolean;
  fskBlocked: boolean;
  /** FSK age rating (e.g. 12 -> 20:00-06:00 Berlin, 16/18 -> 22:00-06:00 Berlin) when declared. */
  fskMinimumAge?: number | null;
  drmProtected: boolean;
  expired: boolean;
  ptmdUrl: string | null;
  originalLanguage: string | null;
  renditions: ZdfMediaRendition[];
  subtitleTracks: SourceSubtitleTrack[];
  audioTracks: SourceAudioTrack[];
  availability: SourceAvailability;
}

export interface ZdfHlsResolution {
  videoUrl: string;
  audioUrl?: string;
  language: "de" | string | null;
  width: number | null;
  height: number | null;
  bandwidthBps: number | null;
  originalVersion: boolean;
  audioDescription: boolean;
  signLanguage: boolean;
  clearSpeech: boolean;
  secondaryAudio?: {
    url: string;
    language: string;
    title?: string;
  };
  subtitleTracks: SourceSubtitleTrack[];
  audioTracks: SourceAudioTrack[];
}
