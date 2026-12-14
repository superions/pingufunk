import type { YoutubeSelection } from "@/lib/youtube-source";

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
}
