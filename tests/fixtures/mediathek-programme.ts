import type { ApiResultItem, TvdbData } from "@/types";
import type { MediathekProgrammeBinding } from "@/lib/mediathek-programme";
import { createJobSpec, type JobSpec } from "@/lib/job-spec";
import { mediaSourceIdentity } from "@/sources/enrichment-store";

export const programmeBinding: MediathekProgrammeBinding = {
  website: "https://example.invalid/programmes/solstice",
  source: { channel: "ZDF", title: "Synthetic Solstice", season: 2019, episode: 1 },
  target: { season: 8, episode: 1 },
};
export const programmeItem: ApiResultItem = {
  channel: "ZDF",
  topic: "Synthetic Series",
  title: "Synthetic Solstice (S2019/E01)",
  description: "Synthetic programme binding; no real media or library state.",
  filmlisteTimestamp: 1_700_000_000,
  duration: 120,
  size: 100_000,
  url_website: programmeBinding.website,
  url_video: "https://example.invalid/solstice.mp4",
  url_video_hd: "",
  url_video_low: "",
};
export const programmeShow: TvdbData = {
  id: 123,
  name: "Synthetic Series",
  germanName: null,
  aliases: [],
  mediathekProgrammes: [programmeBinding],
  sonarrVerifiedCoordinates: ["8:1"],
  episodes: [
    {
      name: "Midsummer",
      seasonNumber: 8,
      episodeNumber: 1,
      aired: new Date("2019-03-01T20:15:00Z"),
      runtime: 2,
      metadataSource: "sonarr",
    },
  ],
};
export const programmeExpectations: JobSpec = createJobSpec({
  url: programmeItem.url_video,
  audioLanguage: "de",
  programmeBinding: {
    ...programmeBinding,
    tvdbId: 123,
    topic: "Synthetic Series",
    renditionIdentity: mediaSourceIdentity(programmeItem.url_video),
    sourceDurationSeconds: 120,
    metadataDurationSeconds: 120,
    tolerancePercent: 10,
  },
});

export const pairedProgrammeBindings: MediathekProgrammeBinding[] = [2, 3].map((episode) => ({
  website: "https://example.invalid/programmes/whole",
  source: { channel: "ZDF", title: "Whole Programme", season: 10, episode: 13 },
  target: { season: 0, episode },
}));
export const pairedProgrammeItem: ApiResultItem = {
  ...programmeItem,
  title: "Whole Programme (S10/E13)",
  url_website: pairedProgrammeBindings[0].website,
  url_video: "https://example.invalid/whole.mp4",
};
export const pairedProgrammeShow: TvdbData = {
  ...programmeShow,
  mediathekProgrammes: pairedProgrammeBindings,
  sonarrVerifiedCoordinates: ["0:2", "0:3"],
  episodes: [2, 3].map((episodeNumber) => ({
    ...programmeShow.episodes[0],
    name: "TBA",
    seasonNumber: 0,
    episodeNumber,
    runtime: 1,
  })),
};
export const pairedProgrammeExpectations: JobSpec = createJobSpec({
  url: pairedProgrammeItem.url_video,
  audioLanguage: "de",
  programmeBinding: {
    website: pairedProgrammeBindings[0].website,
    source: pairedProgrammeBindings[0].source,
    tvdbId: 123,
    topic: "Synthetic Series",
    targets: [
      { season: 0, episode: 2 },
      { season: 0, episode: 3 },
    ],
    renditionIdentity: mediaSourceIdentity(pairedProgrammeItem.url_video),
    sourceDurationSeconds: 120,
    metadataDurationSeconds: 120,
    tolerancePercent: 10,
  },
});
