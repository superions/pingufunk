/** Concrete rendition selector keys shared across Newznab, UI and source modules. */
export type RenditionSelector = "hd" | "sd" | "low" | "2160p" | "1080p" | "720p" | "576p" | "480p";

/** Catalogue updates, broadcast instants and rights are independent source facts. */
export interface ContentDates {
  catalogueUpdatedAt?: number;
  broadcastAt?: number;
  /** An otherwise unspecified provider date; never a production year or rights start. */
  providerDate?: number;
  /** An explicitly day-precise provider date; never promoted to midnight, broadcast or rights. */
  providerDay?: string;
}

export type SourceAvailability =
  | { state: "unknown" }
  | {
      state: "declared_rights";
      provenance:
        | "arte_player"
        | "ard_player"
        | "zdf_player"
        | "srf_il"
        | "orf_on"
        | "kika_api"
        | "phoenix_api";
      checkedAt: number;
      beginsAt: number | null;
      endsAt: number | null;
      /** Exact URLs of the already verified programme, not stable/signature-stripped aliases. */
      urls: string[];
    };

export type AvailabilityState =
  "unknown" | "rights_current" | "not_yet" | "expired" | "conflicting";

export type YoutubeVideoCodec = "h264" | "vp9" | "av1";
export type YoutubeAudioCodec = "aac" | "opus";

/** Optional codec/channel hints proven by source adapters or MP4/HLS inspection (`R3.3` / `R4.4a`). */
export interface SourceMediaCodecs {
  videoCodec?: "h264" | "hevc" | "vp9" | "av1";
  audioCodec?: "aac" | "opus" | "ac3" | "eac3";
  audioChannels?: "2.0" | "5.1" | "7.1";
}

type YoutubeProgrammeTarget =
  | { kind: "series"; targetId: number; season: number; episode: number }
  | { kind: "movie"; targetId: number };

export interface YoutubeSourceIdentity {
  version: 1;
  family: "youtube";
  videoId: string;
  channelId: string;
  playlistId?: string;
  mappingRevision: string;
  programme: YoutubeProgrammeTarget;
  originalTitle: string;
}

export interface YoutubeSelection {
  videoFormat: string;
  audioFormat: string;
  audioTrack: string;
  language: string;
  width: number;
  height: number;
  duration: number;
  vcodec?: YoutubeVideoCodec;
  acodec?: YoutubeAudioCodec;
}

export interface YoutubeSourceReference extends YoutubeSourceIdentity {
  selection: YoutubeSelection;
}

interface MediathekProgrammeTarget {
  season: number;
  episode: number;
}

export interface MediathekProgrammeBinding {
  website: string;
  source: {
    channel: string;
    title: string;
    season: number;
    episode: number;
  };
  target: MediathekProgrammeTarget;
}

interface MediathekProgrammeIdentity extends MediathekProgrammeBinding {
  tvdbId: number;
  topic: string;
}

export interface MediathekProgrammePairIdentity {
  website: string;
  source: {
    channel: string;
    title: string;
    season: number;
    episode: number;
  };
  targets: [MediathekProgrammeTarget, MediathekProgrammeTarget];
  tvdbId: number;
  topic: string;
}

export type MediathekProgrammeMatch = MediathekProgrammeIdentity | MediathekProgrammePairIdentity;

/** Server-verified per-rendition audio evidence owned by Pillar 3 source modules. */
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
  codec?: SourceMediaCodecs["audioCodec"];
  channels?: number;
}
