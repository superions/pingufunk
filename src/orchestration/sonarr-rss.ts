import { LRUCache } from "lru-cache";
import {
  cacheContextEpoch,
  coalesceMetadata,
  metadataCacheKey,
  registerCacheClearHook,
} from "@/lib/cache";
import { createProcessSingleton } from "@/lib/process-singleton";
import { getConfiguredLanguagePolicy, getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import {
  openSonarrSession,
  mergeSonarrShow,
  SonarrUnavailableError,
} from "@/inventory/sonarr-provider";
import { arrSeriesToSonarrShow, listArrSeriesSnapshots } from "@/inventory/store";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/lib/ruleset-identity";
import { matchSonarrEpisodes } from "@/matching/pipeline";
import { normalizeMatchText } from "@/matching/title-normalize";
import { tvSearchQueries, verifiedRuleTopics } from "@/matching/tv-search-terms";
import { getRulesetContext } from "@/matching/rulesets";
import {
  queryContent,
  searchCacheContext,
  RSS_SOURCE_WINDOW_ATTEMPTS,
} from "@/orchestration/content-search";
import { arteVideoId } from "@/sources/registry";
import type { ApiResultItem, MatchedEpisodeInfo, TvdbData } from "@/types";

interface Snapshot {
  shows: Array<{
    recent: TvdbData;
    complete: TvdbData;
    missingAirings: Array<{ coordinate: string; aired: Date }>;
  }>;
  expiresAt: number;
}
const rssState = createProcessSingleton("matching.sonarrRss", () => {
  const state = {
    snapshots: new LRUCache<string, Snapshot>({ max: 16 }),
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
const { snapshots, cursors, snapshotBackfillCursors, historicalCursors, historicalOwners } =
  rssState;
const HISTORICAL_DISCOVERY_BATCH = 16;
const SNAPSHOT_BACKFILL_BATCH = 6;
const SNAPSHOT_BACKFILL_BUDGET_MS = 2_500;
const BASE_LOAD_CONCURRENCY = 16;

interface IndexedRssWindow {
  byTopic: Map<string, ApiResultItem[]>;
  byYoutubeTvdbId: Map<number, ApiResultItem[]>;
  sharedArteItems: ApiResultItem[];
}

function indexRssWindow(items: readonly ApiResultItem[]): IndexedRssWindow {
  const byTopic = new Map<string, ApiResultItem[]>();
  const byYoutubeTvdbId = new Map<number, ApiResultItem[]>();
  const sharedArteItems: ApiResultItem[] = [];

  for (const item of items) {
    if (item.sourceRef) {
      if (item.sourceRef.programme.kind === "series") {
        const targetId = item.sourceRef.programme.targetId;
        const bucket = byYoutubeTvdbId.get(targetId);
        if (bucket) bucket.push(item);
        else byYoutubeTvdbId.set(targetId, [item]);
      }
      continue;
    }

    const topicKey = normalizeMatchText(item.topic);
    if (topicKey) {
      const bucket = byTopic.get(topicKey);
      if (bucket) bucket.push(item);
      else byTopic.set(topicKey, [item]);
    }

    if (
      isSharedSeriesTopic(item.topic) &&
      item.verifiedProviderItemId?.sourceModule === "arte" &&
      item.verifiedProviderItemId.id === arteVideoId(item.url_website)
    ) {
      sharedArteItems.push(item);
    }
  }

  return { byTopic, byYoutubeTvdbId, sharedArteItems };
}

function collectWindowCandidatesForShow(
  show: TvdbData,
  ruleTopics: readonly string[],
  indexed: IndexedRssWindow
): ApiResultItem[] {
  const seen = new Set<ApiResultItem>();
  const topicKeys = new Set(
    [show.name, show.germanName, ...show.aliases.map((a) => a.name), ...ruleTopics]
      .filter((name): name is string => Boolean(name))
      .map(normalizeMatchText)
      .filter(Boolean)
  );
  for (const key of topicKeys) {
    const bucket = indexed.byTopic.get(key);
    if (bucket) {
      for (const item of bucket) seen.add(item);
    }
  }
  const ytItems = indexed.byYoutubeTvdbId.get(show.id);
  if (ytItems) {
    for (const item of ytItems) seen.add(item);
  }
  for (const arteItem of indexed.sharedArteItems) {
    if (hasSharedTopicSeriesEvidence(arteItem, show)) seen.add(arteItem);
  }
  return [...seen];
}

function matchIdentityKey(match: MatchedEpisodeInfo): string {
  const mediaUrl =
    match.item.url_video_hd ||
    match.item.url_video ||
    match.item.url_video_low ||
    match.item.url_website;
  return `${match.tvdbId}:${match.episode.seasonNumber}:${match.episode.episodeNumber}:${mediaUrl}`;
}

async function loadBasesBounded(
  tvdbIds: number[],
  loadBase: (tvdbId: number) => Promise<TvdbData | null>,
  deadlineAt: number
): Promise<Map<number, TvdbData | null>> {
  const results = new Map<number, TvdbData | null>();
  let cursor = 0;
  const worker = async () => {
    while (cursor < tvdbIds.length) {
      if (Date.now() >= deadlineAt) break;
      const tvdbId = tvdbIds[cursor++];
      if (tvdbId === undefined) break;
      try {
        results.set(tvdbId, await loadBase(tvdbId));
      } catch {
        // Supplemental base lookup failure for one series never blocks matching the ArrSnapshot.
        results.set(tvdbId, null);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(BASE_LOAD_CONCURRENCY, tvdbIds.length) }, worker)
  );
  return results;
}

interface PreparedSnapshotSeries {
  merged: TvdbData;
  missingCoordinates: Set<string>;
  ruleTopics: string[];
}

async function matchSeriesViaCatalogueQueries(
  entry: PreparedSnapshotSeries,
  minimum: number,
  tolerance: number,
  languagePolicy: Awaited<ReturnType<typeof getConfiguredLanguagePolicy>>,
  hlsEnabled: boolean,
  deadlineAt: number,
  perSeriesCapMs: number
): Promise<MatchedEpisodeInfo[]> {
  const remainingMs = Math.trunc(deadlineAt - Date.now());
  if (remainingMs <= 0) return [];
  const { merged, missingCoordinates, ruleTopics } = entry;
  const searchQueries = tvSearchQueries(merged, merged.germanName || merged.name).slice(0, 2);
  const seriesBudget = new HttpRequestBudget(
    6,
    Math.max(1, Math.min(15_000, Math.min(remainingMs, perSeriesCapMs)))
  );
  const candidates: ApiResultItem[] = [];
  for (const query of searchQueries) {
    if (Date.now() >= deadlineAt) break;
    const page = await queryContent([query], 500, {
      arteSeries: merged,
      deferLanguageSelection: true,
      requestBudget: seriesBudget,
    });
    if (page) candidates.push(...page);
  }
  if (candidates.length === 0) return [];
  const uniqueCandidates = [
    ...new Map(candidates.map((item) => [JSON.stringify(item), item])).values(),
  ];
  return matchSonarrEpisodes(
    merged,
    uniqueCandidates,
    minimum,
    tolerance,
    languagePolicy,
    hlsEnabled,
    true,
    ruleTopics
  ).filter((match) =>
    missingCoordinates.has(`${match.episode.seasonNumber}:${match.episode.episodeNumber}`)
  );
}

/**
 * Pagination reuses 60s metadata goals, never media URLs/proof.
 * When `ArrInventory` is populated and `rssWindowItems` is supplied by RSS sync, ALL monitored
 * series are matched in-memory in O(N + M) against the already-fetched RSS window (preventing
 * alphabetical starvation and 15s budget timeouts), followed by a small rotating backfill slice
 * for older republished episodes outside the window.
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

  // Prefer persistent read-only ArrInventory snapshot when populated (covers arbitrarily old
  // republished episodes locally against CatalogueStore with zero live Sonarr API calls).
  const snapshotSeries = await listArrSeriesSnapshots({
    monitoredOnly: true,
    includeEpisodes: true,
  });
  if (snapshotSeries.length > 0) {
    const deadlineAt = callerBudget?.deadlineAt ?? Date.now() + 20_000;
    const wantedSeries = snapshotSeries
      .map((seriesRow) => ({
        seriesRow,
        missingCoordinates: new Set(
          seriesRow.episodes
            .filter((ep) => ep.monitored && !ep.hasFile)
            .map((ep) => `${ep.seasonNumber}:${ep.episodeNumber}`)
        ),
      }))
      .filter((entry) => entry.missingCoordinates.size > 0);
    if (wantedSeries.length === 0) return [];

    const baseByTvdbId = await loadBasesBounded(
      wantedSeries.map((entry) => entry.seriesRow.tvdbId),
      loadBase,
      deadlineAt
    );

    const prepared: PreparedSnapshotSeries[] = wantedSeries.flatMap(
      ({ seriesRow, missingCoordinates }) => {
        const base = baseByTvdbId.get(seriesRow.tvdbId) ?? null;
        // Match against the COMPLETE episode list so repeated episode titles on already-owned
        // episodes remain ambiguous instead of being mislabeled as a different missing episode.
        const merged = mergeSonarrShow(base, arrSeriesToSonarrShow(seriesRow));
        if (!merged) return [];
        return [{ merged, missingCoordinates, ruleTopics: verifiedRuleTopics(merged) }];
      }
    );
    if (prepared.length === 0) return [];

    const matches: MatchedEpisodeInfo[] = [];
    const seenMatches = new Set<string>();
    const appendMatches = (list: MatchedEpisodeInfo[]) => {
      for (const match of list) {
        const key = matchIdentityKey(match);
        if (!seenMatches.has(key)) {
          seenMatches.add(key);
          matches.push(match);
        }
      }
    };

    // Phase A: Zero-I/O in-memory match across ALL monitored series (A–Z) against the RSS window.
    if (rssWindowItems !== undefined) {
      if (rssWindowItems.length > 0) {
        const indexed = indexRssWindow(rssWindowItems);
        for (const { merged, missingCoordinates, ruleTopics } of prepared) {
          const windowCandidates = collectWindowCandidatesForShow(merged, ruleTopics, indexed);
          if (windowCandidates.length === 0) continue;
          const matched = matchSonarrEpisodes(
            merged,
            windowCandidates,
            minimum,
            tolerance,
            languagePolicy,
            hlsEnabled,
            true,
            ruleTopics
          ).filter((match) =>
            missingCoordinates.has(`${match.episode.seasonNumber}:${match.episode.episodeNumber}`)
          );
          appendMatches(matched);
        }
      }

      // Phase B: Small rotating historical backfill slice for older republished episodes outside
      // the primary RSS window, strictly gated on remaining budget so enrichment headroom holds.
      const backfillDeadlineAt = Math.min(deadlineAt, Date.now() + SNAPSHOT_BACKFILL_BUDGET_MS);
      const hasBackfillBudget =
        (callerBudget ? callerBudget.remainingAttempts > 0 : true) &&
        backfillDeadlineAt - Date.now() >= 400;
      if (hasBackfillBudget) {
        const cursorKey = `epoch:${cacheContextEpoch()}`;
        const start = (snapshotBackfillCursors.get(cursorKey) ?? 0) % prepared.length;
        const sliceCount = Math.min(SNAPSHOT_BACKFILL_BATCH, prepared.length);
        let examined = 0;
        for (let offset = 0; offset < sliceCount; offset++) {
          if (Date.now() >= backfillDeadlineAt) break;
          const entry = prepared[(start + offset) % prepared.length];
          examined++;
          appendMatches(
            await matchSeriesViaCatalogueQueries(
              entry,
              minimum,
              tolerance,
              languagePolicy,
              hlsEnabled,
              backfillDeadlineAt,
              1_500
            )
          );
        }
        if (examined > 0) {
          snapshotBackfillCursors.set(cursorKey, (start + examined) % prepared.length);
        }
      }
      return matches;
    }

    // Standalone caller path (no pre-fetched RSS window): bounded direct catalogue queries.
    for (const entry of prepared) {
      if (Date.now() >= deadlineAt) break;
      appendMatches(
        await matchSeriesViaCatalogueQueries(
          entry,
          minimum,
          tolerance,
          languagePolicy,
          hlsEnabled,
          deadlineAt,
          8_000
        )
      );
    }
    return matches;
  }

  const session = await openSonarrSession();
  if (!session) return [];
  const epoch = cacheContextEpoch();
  const rulesContext = getRulesetContext();
  const window = Number(
    configuredSetting(
      "integration.sonarr.windowDays",
      await getSetting("integration.sonarr.windowDays")
    )
  );
  if (
    !Number.isSafeInteger(window) ||
    window < 1 ||
    window > 90 ||
    !Number.isSafeInteger(tolerance) ||
    tolerance < 0 ||
    tolerance > 25
  )
    throw new SonarrUnavailableError();
  const key = metadataCacheKey(
    "sonarr-rss",
    [window, tolerance, minimum, await searchCacheContext(), rulesContext],
    session.cacheIdentity
  );
  const cached = snapshots.get(key);
  const buildSnapshot = async () => {
    const budget = callerBudget ?? new HttpRequestBudget();
    const now = Date.now();
    const cutoff = now - window * 86_400_000;
    const reusable = cached && now < cached.expiresAt ? cached : undefined;
    const inventory = reusable
      ? []
      : (await session.inventory(budget))
          .filter((series) => series.monitored)
          .sort((a, b) => a.tvdbId - b.tvdbId);
    const start = inventory.length ? (cursors.get(key) ?? 0) % inventory.length : 0;
    const matches: MatchedEpisodeInfo[] = [];
    const shows: Snapshot["shows"] = [];
    const pendingHistorical: Array<{
      key: string;
      show: TvdbData;
      batch: MatchedEpisodeInfo[];
      next: number;
    }> = [];
    let examined = 0;
    let episodeCount = 0;
    // Reserve one episode lookup and one source attempt per selected series.
    // A full source page may consume more; its failure aborts the entire snapshot.
    const reserved = callerBudget ? RSS_SOURCE_WINDOW_ATTEMPTS : 0;
    // Account for the actual paginated primary window, not a historical page count.
    const available = Math.max(0, budget.remainingAttempts - reserved);
    const count = reusable
      ? reusable.shows.length
      : Math.min(5, inventory.length, Math.floor(available / 2));
    for (let index = 0; index < count && episodeCount < 50; index++) {
      let show: TvdbData;
      let complete: TvdbData;
      let missingAirings: Snapshot["shows"][number]["missingAirings"];
      if (reusable) {
        ({ recent: show, complete, missingAirings } = structuredClone(reusable.shows[index]));
        show.episodes = show.episodes.filter(
          (episode) =>
            episode.metadataSource !== "sonarr" ||
            (episode.aired && episode.aired.getTime() >= cutoff && episode.aired.getTime() <= now)
        );
      } else {
        const series = inventory[(start + index) % inventory.length];
        const supplemental = await session.episodes(series, budget);
        const episodes = supplemental.episodes
          .filter(
            (episode) =>
              episode.aired && episode.aired.getTime() >= cutoff && episode.aired.getTime() <= now
          )
          .sort(
            (a, b) =>
              b.aired!.getTime() - a.aired!.getTime() ||
              a.seasonNumber - b.seasonNumber ||
              a.episodeNumber - b.episodeNumber
          )
          .slice(0, 50 - episodeCount);
        const base = await loadBase(series.tvdbId);
        show = mergeSonarrShow(base, { ...supplemental, episodes })!;
        complete = mergeSonarrShow(base, supplemental)!;
        missingAirings = supplemental.episodes.flatMap((episode) =>
          episode.monitored && !episode.hasFile && episode.aired
            ? [
                {
                  coordinate: `${episode.seasonNumber}:${episode.episodeNumber}`,
                  aired: episode.aired,
                },
              ]
            : []
        );
      }
      shows.push({ recent: show, complete, missingAirings });
      examined++;
      episodeCount += show.episodes.filter((episode) => episode.metadataSource === "sonarr").length;
      const historicalCoordinates = new Set(
        missingAirings
          .filter(({ aired }) => aired.getTime() < cutoff)
          .map(({ coordinate }) => coordinate)
      );
      const oldMissing = historicalCoordinates.size > 0;
      if (!show.episodes.some((episode) => episode.metadataSource === "sonarr") && !oldMissing)
        continue;
      const candidates = [];
      // Reserve the remaining series lookups and primary RSS window. Broader
      // retrieval never resets the ten-attempt budget or starves its cursor.
      const maxQueries = Math.max(
        1,
        budget.remainingAttempts - reserved - (count - index - 1) * (reusable ? 1 : 2)
      );
      for (const query of tvSearchQueries(show).slice(0, maxQueries)) {
        // One logical query can consume several pages. Bound its candidate
        // window before fetching, rather than lending it the primary owner's slots.
        const pages = budget.remainingAttempts - reserved - (count - index - 1) * 2;
        if (pages < 1) break;
        const page = await queryContent([query], 5000, {
          requestBudget: budget,
          arteSeries: show,
          deferLanguageSelection: true,
          maxCandidatePages: Math.min(5, pages),
        });
        if (page === null) throw new SonarrUnavailableError();
        candidates.push(...page);
      }
      const uniqueCandidates = [
        ...new Map(candidates.map((item) => [JSON.stringify(item), item])).values(),
      ];
      matches.push(
        ...matchSonarrEpisodes(
          show,
          uniqueCandidates,
          minimum,
          tolerance,
          languagePolicy,
          hlsEnabled,
          true,
          verifiedRuleTopics(show)
        )
      );
      if (oldMissing && budget.remainingAttempts > 0) {
        // Match against the complete series before selecting missing episodes:
        // a repeated title elsewhere must remain ambiguous, even if it has a file.
        const historical = matchSonarrEpisodes(
          complete,
          uniqueCandidates,
          minimum,
          tolerance,
          languagePolicy,
          hlsEnabled,
          true,
          verifiedRuleTopics(complete)
        ).filter((match) =>
          historicalCoordinates.has(`${match.episode.seasonNumber}:${match.episode.episodeNumber}`)
        );
        if (historical.length) {
          const cursorKey = JSON.stringify([key, complete.id]);
          const start = (historicalCursors.get(cursorKey) ?? 0) % historical.length;
          const batch = [...historical.slice(start), ...historical.slice(0, start)].slice(
            0,
            HISTORICAL_DISCOVERY_BATCH
          );
          pendingHistorical.push({
            key: cursorKey,
            show: complete,
            batch,
            next: (start + batch.length) % historical.length,
          });
        }
      }
    }
    if (
      Date.now() >= budget.deadlineAt ||
      epoch !== cacheContextEpoch() ||
      rulesContext !== getRulesetContext()
    )
      throw new SonarrUnavailableError();
    if (pendingHistorical.length) {
      const owner = (historicalOwners.get(key) ?? 0) % pendingHistorical.length;
      const selected = pendingHistorical[owner];
      matches.push(...selected.batch);
      historicalCursors.set(selected.key, selected.next);
      historicalOwners.set(key, (owner + 1) % pendingHistorical.length);
    }
    // No response snapshot or series cursor movement precedes this boundary.
    if (!reusable)
      snapshots.set(key, { shows: structuredClone(shows), expiresAt: Date.now() + 60_000 });
    if (!reusable && inventory.length) cursors.set(key, (start + examined) % inventory.length);
    return matches;
  };
  // Foreground searches cannot inherit another caller's timeout/attempt counter.
  return structuredClone(
    await (callerBudget ? buildSnapshot() : coalesceMetadata(key, buildSnapshot))
  );
}
