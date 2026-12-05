/**
 * Minimal transitional stub for deferred TV search delivery until A5.1 removes
 * tv-search-delivery completely in favor of the linear matching pipeline + local catalogue.
 */
import type { HttpRequestBudget } from "@/lib/fetch-retry";
import type { MatchedEpisodeInfo, NewznabItem, TvdbData } from "@/types";
import type { QualityPreference } from "./rendition-quality";

export const TV_DELIVERY_KEY = "internal.tv-delivery.v2";

export async function registerTvSearchDelivery(
  _tvdbData: TvdbData,
  _matches: MatchedEpisodeInfo[],
  _budget: HttpRequestBudget,
  _quality?: QualityPreference,
  _hlsEnabled?: boolean,
  _rulesetContext?: string
): Promise<void> {
  // Persisted SourceEnrichment now retains facts directly across searches.
}

export async function getTvSearchDeliveryItems(
  _loadBase: (tvdbId: number) => Promise<TvdbData | null>,
  _budget?: HttpRequestBudget,
  _quality?: QualityPreference,
  _hlsEnabled?: boolean
): Promise<NewznabItem[]> {
  return [];
}
