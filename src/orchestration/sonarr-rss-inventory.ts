import type { LRUCache } from "lru-cache";
import { cacheContextEpoch } from "@/lib/cache";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { getConfiguredLanguagePolicy } from "@/lib/settings";
import { mergeSonarrShow } from "@/inventory/sonarr-provider";
import { arrSeriesToSonarrShow } from "@/inventory/store";
import type { InventorySeriesSnapshot } from "@/inventory/types";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/lib/ruleset-identity";
import { matchSonarrEpisodes } from "@/matching/pipeline";
import { normalizeMatchText } from "@/matching/title-normalize";
import { tvSearchQueries, verifiedRuleTopics } from "@/matching/tv-search-terms";
import { queryContent } from "@/orchestration/content-search";
import { arteVideoId } from "@/sources/registry";
import type { ApiResultItem, MatchedEpisodeInfo, TvdbData } from "@/types";

const SNAPSHOT_BACKFILL_BATCH = 6;
const SNAPSHOT_BACKFILL_BUDGET_MS = 2_500;
const BASE_LOAD_CONCURRENCY = 16;

interface IndexedRssWindow {
  byTopic: Map<string, ApiResultItem[]>;
  byYoutubeTvdbId: Map<number, ApiResultItem[]>;
  sharedArteItems: ApiResultItem[];
}

interface PreparedSnapshotSeries {
  merged: TvdbData;
  missingCoordinates: Set<string>;
  ruleTopics: string[];
}

/**
 * Edition- and slot-safe O(1) candidate dedup key.
 * Covers all 3 video slots (`url_video_hd`/`url_video`/`url_video_low`), `url_website`,
 * and all language/accessibility flags so neither `url_video_low`-only entries nor
 * parallel ARTE/ARD editions sharing a website URL collapse into one candidate.
 */
function rssCandidateDedupKey(item: ApiResultItem): string {
  return [
    item.channel,
    item.topic,
    item.title,
    String(item.duration),
    String(item.filmlisteTimestamp),
    item.url_video_hd,
    item.url_video,
    item.url_video_low,
    item.url_website,
    item.audioLanguage ?? "",
    item.originalVersion ? "1" : "0",
    item.audioDescription ? "1" : "0",
    item.signLanguage ? "1" : "0",
    item.clearSpeech ? "1" : "0",
    item.sourceRef?.videoId ?? "",
  ].join("\0");
}

/** Deduplicate RSS candidate arrays in O(n) while preserving distinct video slots and editions. */
export function dedupeRssCandidates(candidates: readonly ApiResultItem[]): ApiResultItem[] {
  const unique = new Map<string, ApiResultItem>();
  for (const item of candidates) {
    const key = rssCandidateDedupKey(item);
    if (!unique.has(key)) unique.set(key, item);
  }
  return [...unique.values()];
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
  return matchSonarrEpisodes(
    merged,
    dedupeRssCandidates(candidates),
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
 * Match all monitored ArrInventory series in-memory against the fetched RSS window
 * (Phase A) plus a small rotating catalogue backfill slice (Phase B), or via bounded
 * direct catalogue queries for standalone callers.
 */
export async function matchSonarrInventorySnapshot(params: {
  snapshotSeries: InventorySeriesSnapshot[];
  loadBase: (tvdbId: number) => Promise<TvdbData | null>;
  minimum: number;
  tolerance: number;
  languagePolicy: Awaited<ReturnType<typeof getConfiguredLanguagePolicy>>;
  hlsEnabled: boolean;
  callerBudget?: HttpRequestBudget;
  rssWindowItems?: readonly ApiResultItem[];
  snapshotBackfillCursors: LRUCache<string, number>;
}): Promise<MatchedEpisodeInfo[]> {
  const {
    snapshotSeries,
    loadBase,
    minimum,
    tolerance,
    languagePolicy,
    hlsEnabled,
    callerBudget,
    rssWindowItems,
    snapshotBackfillCursors,
  } = params;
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
      // Match against the COMPLETE episode list so repeated titles on owned episodes stay ambiguous.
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

  if (rssWindowItems !== undefined) {
    if (rssWindowItems.length > 0) {
      const indexed = indexRssWindow(rssWindowItems);
      for (const { merged, missingCoordinates, ruleTopics } of prepared) {
        const windowCandidates = collectWindowCandidatesForShow(merged, ruleTopics, indexed);
        if (windowCandidates.length === 0) continue;
        appendMatches(
          matchSonarrEpisodes(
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
          )
        );
      }
    }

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
        examined++;
        appendMatches(
          await matchSeriesViaCatalogueQueries(
            prepared[(start + offset) % prepared.length],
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
