import type { MatchedEpisodeInfo } from "@/types";

/** All consumers use the complete verified scope; the legacy episode remains its first member. */
export const matchedEpisodeScope = (info: MatchedEpisodeInfo) =>
  info.pairedEpisodes ?? [info.episode];
