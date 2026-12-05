/**
 * Thin backwards-compatible facade delegating to Pillar 1 (`src/metadata/`).
 * All series metadata resolution (curated shows.json, persistent TVDB/TMDB DB cache,
 * and persistent read-only ArrInventory snapshot) lives under `src/metadata/`.
 */
import type { HttpRequestBudget } from "@/lib/fetch-retry";
import type { TvdbData } from "@/types";
import {
  getBaseSeriesForRss,
  getBaseSeriesMetadata,
  getCatalogueShowIdentities,
  resolveSeries,
} from "@/metadata";

export { getCatalogueShowIdentities };

export function getBaseShowInfoByTvdbId(
  tvdbId: number,
  budget?: HttpRequestBudget
): Promise<TvdbData | null> {
  return getBaseSeriesMetadata(tvdbId, budget);
}

export function getShowInfoByTvdbId(
  tvdbId: number,
  budget?: HttpRequestBudget
): Promise<TvdbData | null> {
  return resolveSeries({ tvdbId }, budget);
}

export function getBaseShowForSonarrRss(tvdbId: number): Promise<TvdbData | null> {
  return getBaseSeriesForRss(tvdbId);
}
