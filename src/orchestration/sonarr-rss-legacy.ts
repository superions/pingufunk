import type { LRUCache } from "lru-cache";
import { cacheContextEpoch, coalesceMetadata, metadataCacheKey } from "@/lib/cache";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { getConfiguredLanguagePolicy, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import {
  mergeSonarrShow,
  openSonarrSession,
  SonarrUnavailableError,
} from "@/inventory/sonarr-provider";
import { matchSonarrEpisodes } from "@/matching/pipeline";
import { getRulesetContext } from "@/matching/rulesets";
import { tvSearchQueries, verifiedRuleTopics } from "@/matching/tv-search-terms";
import {
  queryContent,
  RSS_SOURCE_WINDOW_ATTEMPTS,
  searchCacheContext,
} from "@/orchestration/content-search";
import type { ApiResultItem, MatchedEpisodeInfo, TvdbData } from "@/types";
import { dedupeRssCandidates } from "./sonarr-rss-inventory";

export interface LegacySonarrRssSnapshot {
  shows: Array<{
    recent: TvdbData;
    complete: TvdbData;
    missingAirings: Array<{ coordinate: string; aired: Date }>;
  }>;
  expiresAt: number;
}

export interface LegacySonarrRssCaches {
  snapshots: LRUCache<string, LegacySonarrRssSnapshot>;
  cursors: LRUCache<string, number>;
  historicalCursors: LRUCache<string, number>;
  historicalOwners: LRUCache<string, number>;
}

const HISTORICAL_DISCOVERY_BATCH = 16;

/** Legacy live Sonarr API RSS matcher used only when persistent ArrInventory is empty. */
export async function matchSonarrLegacyLiveSession(params: {
  loadBase: (tvdbId: number) => Promise<TvdbData | null>;
  minimum: number;
  tolerance: number;
  languagePolicy: Awaited<ReturnType<typeof getConfiguredLanguagePolicy>>;
  hlsEnabled: boolean;
  callerBudget?: HttpRequestBudget;
  caches: LegacySonarrRssCaches;
}): Promise<MatchedEpisodeInfo[]> {
  const { loadBase, minimum, tolerance, languagePolicy, hlsEnabled, callerBudget, caches } = params;
  const { snapshots, cursors, historicalCursors, historicalOwners } = caches;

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
    const shows: LegacySonarrRssSnapshot["shows"] = [];
    const pendingHistorical: Array<{
      key: string;
      show: TvdbData;
      batch: MatchedEpisodeInfo[];
      next: number;
    }> = [];
    let examined = 0;
    let episodeCount = 0;
    const reserved = callerBudget ? RSS_SOURCE_WINDOW_ATTEMPTS : 0;
    const available = Math.max(0, budget.remainingAttempts - reserved);
    const count = reusable
      ? reusable.shows.length
      : Math.min(5, inventory.length, Math.floor(available / 2));

    for (let index = 0; index < count && episodeCount < 50; index++) {
      let show: TvdbData;
      let complete: TvdbData;
      let missingAirings: LegacySonarrRssSnapshot["shows"][number]["missingAirings"];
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

      const candidates: ApiResultItem[] = [];
      const maxQueries = Math.max(
        1,
        budget.remainingAttempts - reserved - (count - index - 1) * (reusable ? 1 : 2)
      );
      for (const query of tvSearchQueries(show).slice(0, maxQueries)) {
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

      const uniqueCandidates = dedupeRssCandidates(candidates);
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
          const cursorStart = (historicalCursors.get(cursorKey) ?? 0) % historical.length;
          const batch = [
            ...historical.slice(cursorStart),
            ...historical.slice(0, cursorStart),
          ].slice(0, HISTORICAL_DISCOVERY_BATCH);
          pendingHistorical.push({
            key: cursorKey,
            show: complete,
            batch,
            next: (cursorStart + batch.length) % historical.length,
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

    if (!reusable)
      snapshots.set(key, { shows: structuredClone(shows), expiresAt: Date.now() + 60_000 });
    if (!reusable && inventory.length) cursors.set(key, (start + examined) % inventory.length);
    return matches;
  };

  return structuredClone(
    await (callerBudget ? buildSnapshot() : coalesceMetadata(key, buildSnapshot))
  );
}
