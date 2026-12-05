import { registerLiveArrMetadataFallback } from "@/metadata/arr-bridge";
import { openSonarrSession } from "./sonarr-provider";
import { getRadarrMovie } from "./radarr-provider";

function normalizeImdb(imdbId?: string | null): string | null {
  if (!imdbId) return null;
  const trimmed = imdbId.trim().toLowerCase();
  if (/^tt\d+$/.test(trimmed)) return trimmed;
  if (/^\d+$/.test(trimmed)) return `tt${trimmed}`;
  return null;
}

/** Register Pillar 2 live Sonarr/Radarr fallback into Pillar 1 without creating a reverse import. */
export function installLiveArrMetadataFallback(): void {
  registerLiveArrMetadataFallback({
    async getLiveSeries(tvdbId, budget) {
      const session = await openSonarrSession();
      if (!session) return null;
      return session.show(tvdbId, budget);
    },
    async findLiveSeriesTvdbId(input, budget) {
      const session = await openSonarrSession();
      if (!session || !budget) return null;
      const inventory = await session.inventory(budget);
      const canonicalImdb = normalizeImdb(input.imdbId);
      const matched = inventory.find(
        (s) =>
          (canonicalImdb && s.imdbId === canonicalImdb) ||
          (input.tmdbId && s.tmdbId === input.tmdbId) ||
          (input.tvMazeId && s.tvMazeId === input.tvMazeId) ||
          (input.tvRageId && s.tvRageId === input.tvRageId)
      );
      return matched?.tvdbId ?? null;
    },
    async getLiveMovie(tmdbId, imdbId, budget) {
      if (!budget) return null;
      return getRadarrMovie(tmdbId, imdbId, budget);
    },
  });
}

installLiveArrMetadataFallback();
