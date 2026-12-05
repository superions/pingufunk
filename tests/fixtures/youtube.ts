import { createJobSpec, type JobSpec } from "@/lib/job-spec";
import { youtubeWatchUrl, type YoutubeSourceReference } from "@/lib/youtube-source";

/** Synthetic stable selectors, never an actual YouTube response or media address. */
export const syntheticYoutubeSource = (): YoutubeSourceReference => ({
  version: 1,
  family: "youtube",
  videoId: "abcdefghijk",
  channelId: "UCaaaaaaaaaaaaaaaaaaaaaa",
  playlistId: "PLsynthetic123456",
  mappingRevision: "a".repeat(64),
  programme: { kind: "series", targetId: 42, season: 1, episode: 1 },
  originalTitle: "Synthetic series, Staffel 2, Folge 1: Concrete episode",
  selection: {
    videoFormat: "137",
    audioFormat: "140-1",
    audioTrack: "140-1",
    language: "de",
    width: 1280,
    height: 720,
    duration: 120,
  },
});

export function syntheticYoutubeExpectations(): JobSpec {
  const source = syntheticYoutubeSource();
  return createJobSpec({
    url: youtubeWatchUrl(source),
    transport: "youtube",
    audioLanguage: "de",
    youtubeRef: source,
  });
}
