import { getSetting } from "@/lib/settings";
import { resolveYoutubeMedia } from "./resolve";
import type { YoutubeSourceReference } from "@/lib/youtube-source";
import type { ApiResultItem } from "@/types";
import {
  DEFAULT_SUBPROCESS_ENRICHMENT_PROFILE,
  type SourceEnrichmentContext,
  type SourceFacts,
  type SourceModule,
} from "../types";
import { mediaSourceIdentity } from "../enrichment-store";

export const youtubeSource: SourceModule = {
  id: "youtube",
  displayName: "YouTube",
  name: "YouTube",
  description: "Kuratierte & lokale YouTube-Kanäle/Playlists (nutzt zentrale Metadaten-Schicht)",
  supportsStreaming: true,
  enrichmentProfile: DEFAULT_SUBPROCESS_ENRICHMENT_PROFILE,
  enabledSettingKey: "provider.youtube.enabled",
  providerCard: {
    id: "youtube",
    name: "YouTube",
    country: "DE",
    order: 30,
    capabilities: {
      supportsHls: false,
      supportsDirectDownload: true,
      requiresProxy: false,
      hasOfficialApi: false,
    },
  },
  matches(item: ApiResultItem): boolean {
    return item.sourceProviderId === "youtube" || Boolean(item.sourceRef);
  },
  async enrich(item: ApiResultItem, ctx: SourceEnrichmentContext): Promise<SourceFacts | null> {
    if (!this.matches(item)) return null;
    if (item.sourceRef && !item.sourceAudioEvidence) {
      const resolved = await resolveYoutubeMedia(
        item.sourceRef,
        ctx.signal ?? AbortSignal.timeout(ctx.timeoutMs ?? 8_000),
        "selection" in item.sourceRef ? item.sourceRef.selection : undefined
      );
      const sourceRef: YoutubeSourceReference = {
        ...item.sourceRef,
        selection: resolved.selection,
      };
      const renditions = resolved.selections?.map((selection) => ({
        ...item.sourceRef!,
        selection,
      }));
      const fingerprint = mediaSourceIdentity(item.url_website, sourceRef);
      const subtitleLanguages = [
        ...new Set(resolved.subtitleTracks.map((track) => track.language)),
      ];
      return {
        sourceModule: "youtube",
        audioLanguage: resolved.selection.language,
        ...(subtitleLanguages.length > 0
          ? {
              subtitleLanguage: subtitleLanguages[0],
              subtitleLanguages,
              subtitleTracks: resolved.subtitleTracks,
            }
          : {}),
        ...(resolved.audioTracks?.length ? { audioTracks: resolved.audioTracks } : {}),
        originalVersion: resolved.originalVersion,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        width: resolved.selection.width,
        height: resolved.selection.height,
        videoDimensions: [
          {
            url: item.url_website,
            width: resolved.selection.width,
            height: resolved.selection.height,
          },
        ],
        sourceAudioEvidence: {
          provider: "youtube",
          videoId: sourceRef.videoId,
          channelId: sourceRef.channelId,
          language: resolved.selection.language,
          mediaIdentity: fingerprint,
          selection: sourceRef.selection,
        },
        extraJson: JSON.stringify({
          sourceRef,
          renditions,
          fingerprint,
          duration: resolved.selection.duration,
          ...(resolved.subtitleTracks.length > 0
            ? { subtitleTracks: resolved.subtitleTracks }
            : {}),
        }),
        status: "ok",
      };
    }
    const primaryDim = item.sourceVideoDimensions?.[0];
    return {
      sourceModule: "youtube",
      audioLanguage: item.audioLanguage ?? null,
      originalVersion: item.originalVersion ?? false,
      audioDescription: item.audioDescription ?? false,
      signLanguage: item.signLanguage ?? false,
      clearSpeech: item.clearSpeech ?? false,
      width: primaryDim?.width ?? null,
      height: primaryDim?.height ?? null,
      videoDimensions: item.sourceVideoDimensions,
      sourceAudioEvidence: item.sourceAudioEvidence,
      extraJson: item.sourceRef ? JSON.stringify({ sourceRef: item.sourceRef }) : null,
      status: "ok",
    };
  },
  async isEnabled() {
    return (await getSetting("provider.youtube.enabled")) === "true";
  },
  async getStatus() {
    const enabled = (await getSetting("provider.youtube.enabled")) === "true";
    return { enabled, healthy: true };
  },
};
