import { LRUCache } from "lru-cache";
import { registerCacheClearHook } from "@/lib/cache";
import { createProcessSingleton } from "@/lib/process-singleton";
import { getConfiguredLanguagePolicy, getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import type { HttpRequestBudget } from "@/lib/fetch-retry";
import { listArrSeriesSnapshots } from "@/inventory/store";
import type { ApiResultItem, MatchedEpisodeInfo, TvdbData } from "@/types";
import { matchSonarrInventorySnapshot } from "./sonarr-rss-inventory";
import { matchSonarrLegacyLiveSession, type LegacySonarrRssSnapshot } from "./sonarr-rss-legacy";

const rssState = createProcessSingleton("matching.sonarrRss", () => {
  const state = {
    snapshots: new LRUCache<string, LegacySonarrRssSnapshot>({ max: 16 }),
    cursors: new LRUCache<string, number>({ max: 16 }),
    snapshotBackfillCursors: new LRUCache<string, number>({ max: 16 }),
    historicalCursors: new LRUCache<string, number>({ max: 256 }),
    historicalOwners: new LRUCache<string, number>({ max: 16 }),
  };
  registerCacheClearHook(() => {
    state.snapshots.clear();
    state.cursors.clear();
    state.snapshotBackfillCursors.clear();
    state.historicalCursors.clear();
    state.historicalOwners.clear();
  });
  return state;
});

/**
 * Match monitored Sonarr episodes for RSS sync.
 * Prefers persistent ArrInventory snapshots (O(N + M) in-memory against `rssWindowItems`),
 * falling back to the legacy live Sonarr session only when no inventory snapshot exists.
 */
export async function getSonarrRssMatches(
  loadBase: (tvdbId: number) => Promise<TvdbData | null>,
  callerBudget?: HttpRequestBudget,
  rssWindowItems?: readonly ApiResultItem[]
): Promise<MatchedEpisodeInfo[]> {
  const tolerance = Number(
    configuredSetting(
      "matching.sonarr.tolerancePercent",
      await getSetting("matching.sonarr.tolerancePercent")
    )
  );
  const minimum = await getMinDurationSeconds();
  const languagePolicy = await getConfiguredLanguagePolicy();
  const hlsEnabled = true;

  const snapshotSeries = await listArrSeriesSnapshots({
    monitoredOnly: true,
    includeEpisodes: true,
  });
  if (snapshotSeries.length > 0) {
    return matchSonarrInventorySnapshot({
      snapshotSeries,
      loadBase,
      minimum,
      tolerance,
      languagePolicy,
      hlsEnabled,
      callerBudget,
      rssWindowItems,
      snapshotBackfillCursors: rssState.snapshotBackfillCursors,
    });
  }

  return matchSonarrLegacyLiveSession({
    loadBase,
    minimum,
    tolerance,
    languagePolicy,
    hlsEnabled,
    callerBudget,
    caches: rssState,
  });
}
