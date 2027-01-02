import { prisma } from "@/lib/db";
import { classifyLanguageEdition, isLanguageEditionVisible } from "@/lib/language-editions";
import type { LanguagePolicy } from "@/lib/language-policy";
import { isRenditionAllowed } from "@/lib/stream-url";
import { matchedEpisodeScope } from "@/lib/episode-scope";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { readPersistentTvdbSeries } from "@/metadata/series";
import { readBundledLocalShow, supplementLocalShow } from "@/metadata/shows-catalogue";
import {
  mergeSonarrShow,
  type SonarrSeriesType,
  type SonarrShow,
} from "@/metadata/sonarr-metadata";
import { parseEpisodeFromTitle } from "@/matching/release-title";
import { ensureRulesetsLoaded } from "@/matching/rulesets";
import { parseMultiPartNotation } from "@/matching/title-normalize";
import { verifiedRuleTopics } from "@/matching/tv-search-terms";
import type { ApiResultItem, MatchedEpisodeInfo, TvdbData, TvdbEpisode } from "@/types";
import {
  buildExplainCandidate,
  explainLanguageRejection,
  parseJsonStringArray,
  previewReleaseTitle,
  summarizeEnrichment,
  type MatchExplainCandidate,
  type StoredEnrichmentLike,
} from "./explain-common";
import {
  buildSeasonConsistentRuntimes,
  matchSonarrEpisodes,
  normalizePositiveRuntime,
  type ShowConcreteTitleIndex,
} from "./series-episode-match";
import { hasMediathekProgrammeBinding, hasSeriesTopicOwnership } from "./series-programme";
import { evaluateSeriesRulesetsReadOnly } from "./series-rulesets";

export interface ReadOnlyLoadedSeries {
  source: "arr_inventory" | "metadata_cache" | "missing";
  show: TvdbData | null;
  aliases: string[];
  averageRuntimeMinutes: number | null;
}

export interface ExplainSeriesOptions {
  season?: number;
  episode?: number;
  minDurationSeconds: number;
  sonarrTolerance: number;
  matchingStrategy: "fuzzy" | "strict";
  matchingThreshold: number;
  languagePolicy: LanguagePolicy;
  enrichmentByItem: ReadonlyMap<ApiResultItem, StoredEnrichmentLike>;
  ruleTopics: readonly string[];
}

function formatEpisodeCode(ep: { seasonNumber: number; episodeNumber: number }): string {
  return `S${String(ep.seasonNumber).padStart(2, "0")}E${String(ep.episodeNumber).padStart(2, "0")}`;
}

function computeAverageRuntime(episodes: readonly TvdbEpisode[]): number | null {
  const runtimes = episodes
    .map((ep) => normalizePositiveRuntime(ep.runtime))
    .filter((rt): rt is number => rt !== null);
  return runtimes.length > 0
    ? Math.round(runtimes.reduce((a, b) => a + b, 0) / runtimes.length)
    : null;
}

function normalizeArrSeriesType(raw: string | null | undefined): SonarrSeriesType {
  const lowered = raw?.trim().toLowerCase();
  return lowered === "daily" || lowered === "anime" ? lowered : "standard";
}

/**
 * Strictly read-only series assembly mirroring `resolveSeries()`: merges persistent `TvdbSeries`
 * (`slug: "tmdb:de"`, DACH aliases), bundled `data/shows.json` (`mediathekProgrammes`), and
 * `ArrSeries`/`ArrEpisode` via `mergeSonarrShow` with zero external HTTP calls and zero DB writes.
 */
export async function loadReadOnlySeries(tvdbId: number): Promise<ReadOnlyLoadedSeries> {
  const [arrSeries, persistedTvdb, localShow] = await Promise.all([
    prisma.arrSeries.findUnique({ where: { tvdbId }, include: { episodes: true } }),
    readPersistentTvdbSeries(tvdbId),
    readBundledLocalShow(tvdbId),
  ]);

  const base = persistedTvdb ? supplementLocalShow(localShow, persistedTvdb) : localShow;

  if (arrSeries) {
    const arrAliases = parseJsonStringArray(arrSeries.aliasesJson);
    const sonarrShow: SonarrShow = {
      series: {
        sonarrId: arrSeries.sonarrId,
        tvdbId,
        title: arrSeries.title,
        monitored: arrSeries.monitored,
        seriesType: normalizeArrSeriesType(arrSeries.seriesType),
        imdbId: arrSeries.imdbId,
        tmdbId: arrSeries.tmdbId,
        tvMazeId: arrSeries.tvMazeId,
        tvRageId: arrSeries.tvRageId,
        aliases: arrAliases,
      },
      episodes: arrSeries.episodes.map((ep) => ({
        sonarrId: ep.sonarrEpisodeId,
        seriesId: arrSeries.sonarrId,
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        ...(ep.absoluteEpisodeNumber !== null && ep.absoluteEpisodeNumber > 0
          ? { absoluteEpisodeNumber: ep.absoluteEpisodeNumber }
          : {}),
        title: ep.title,
        aired: ep.airDateUtc ?? (ep.airDate ? new Date(`${ep.airDate}T00:00:00Z`) : null),
        ...(ep.airDate ? { airedDay: ep.airDate } : {}),
        expectedRuntimeSeconds:
          ep.runtimeMinutes !== null && ep.runtimeMinutes > 0 ? ep.runtimeMinutes * 60 : null,
        monitored: ep.monitored,
        hasFile: ep.hasFile,
      })),
    };
    const merged = mergeSonarrShow(base, sonarrShow)!;
    const aliases = [...new Set(merged.aliases.map((alias) => alias.name).filter(Boolean))];
    return {
      source: "arr_inventory",
      show: merged,
      aliases,
      averageRuntimeMinutes: computeAverageRuntime(merged.episodes),
    };
  }

  if (base) {
    const aliases = [
      ...new Set(
        [
          ...(base.germanName && base.germanName !== base.name ? [base.germanName] : []),
          ...base.aliases.map((alias) => alias.name),
        ].filter(Boolean)
      ),
    ];
    return {
      source: "metadata_cache",
      aliases,
      averageRuntimeMinutes: computeAverageRuntime(base.episodes),
      show: {
        ...base,
        sonarrVerifiedCoordinates: base.episodes.map(
          (ep) => `${ep.seasonNumber}:${ep.episodeNumber}`
        ),
      },
    };
  }

  return { source: "missing", show: null, aliases: [], averageRuntimeMinutes: null };
}

/** Build prioritized series catalogue search terms (verified rule topics first, capped at 6). */
export async function buildSeriesExplainSearchTerms(
  show: TvdbData,
  aliases: readonly string[]
): Promise<{ ruleTopics: string[]; searchTerms: string[] }> {
  await ensureRulesetsLoaded();
  const ruleTopics = verifiedRuleTopics(show);
  const seen = new Set<string>();
  const searchTerms: string[] = [];
  for (const candidate of [...ruleTopics, show.germanName, show.name, ...aliases]) {
    const trimmed = candidate?.trim();
    if (!trimmed) continue;
    const key = trimmed.toLocaleLowerCase("de-DE");
    if (seen.has(key)) continue;
    seen.add(key);
    searchTerms.push(trimmed);
    if (searchTerms.length >= 6) break;
  }
  return { ruleTopics, searchTerms };
}

function diagnoseSeriesRejection(
  item: ApiResultItem,
  show: TvdbData,
  options: ExplainSeriesOptions,
  seasonConsistentRuntimes: ReadonlyMap<number, number>,
  stage3RuntimeRejected: { episode: TvdbEpisode; expectedMinutes: number } | null
): string {
  if (stage3RuntimeRejected) {
    return `Laufzeit außerhalb Toleranz (${Math.round(item.duration / 60)} Min vs. ${stage3RuntimeRejected.expectedMinutes} Min)`;
  }
  if (
    !item.sourceRef &&
    item.topic.trim() !== "" &&
    !hasSeriesTopicOwnership(item, show, options.ruleTopics)
  ) {
    return `Thema „${item.topic}“ nicht der Serie zugeordnet`;
  }
  if (item.duration < options.minDurationSeconds) {
    return `Laufzeit unter Mindestdauer (${Math.round(item.duration / 60)} Min vs. Minimum ${Math.round(options.minDurationSeconds / 60)} Min)`;
  }

  const parsed = parseEpisodeFromTitle(item.title);
  if (
    parsed.season !== null &&
    parsed.episodes.length === 2 &&
    parsed.episodes[1] === parsed.episodes[0] + 1
  ) {
    const ep1 = show.episodes.find(
      (candidate) =>
        candidate.seasonNumber === parsed.season && candidate.episodeNumber === parsed.episodes[0]
    );
    const ep2 = show.episodes.find(
      (candidate) =>
        candidate.seasonNumber === parsed.season && candidate.episodeNumber === parsed.episodes[1]
    );
    if (ep1 && ep2) {
      const rt1 =
        normalizePositiveRuntime(ep1.runtime) ??
        (ep1.seasonNumber > 0 ? (seasonConsistentRuntimes.get(ep1.seasonNumber) ?? null) : null);
      const rt2 =
        normalizePositiveRuntime(ep2.runtime) ??
        (ep2.seasonNumber > 0 ? (seasonConsistentRuntimes.get(ep2.seasonNumber) ?? null) : null);
      if (rt1 !== null && rt2 !== null) {
        const expectedMin = rt1 + rt2;
        if (
          !verifiedDurationCheck(
            item.duration,
            expectedMin * 60,
            options.minDurationSeconds,
            options.sonarrTolerance
          ).accepted
        ) {
          return `Laufzeit außerhalb Toleranz (${Math.round(item.duration / 60)} Min vs. ${expectedMin} Min für Doppelfolge)`;
        }
      }
    }
  }
  if (parsed.season !== null && parsed.episodes.length === 1) {
    const ep = show.episodes.find(
      (candidate) =>
        candidate.seasonNumber === parsed.season && candidate.episodeNumber === parsed.episodes[0]
    );
    if (ep) {
      const coord = `${ep.seasonNumber}:${ep.episodeNumber}`;
      if (show.sonarrBlockedCoordinates?.includes(coord)) {
        return `Episode ${formatEpisodeCode(ep)} wegen Metadaten-Konflikt zwischen TVDB/TMDB und Sonarr gesperrt`;
      }
      const ownRuntime = normalizePositiveRuntime(ep.runtime);
      const effectiveRuntime =
        ownRuntime ??
        (ep.seasonNumber > 0 ? (seasonConsistentRuntimes.get(ep.seasonNumber) ?? null) : null);
      if (effectiveRuntime === null) {
        return "Episode ohne Laufzeitangabe in Sonarr/TVDB (kein sicherer Koordinaten-Match)";
      }
      if (
        !verifiedDurationCheck(
          item.duration,
          effectiveRuntime * 60,
          options.minDurationSeconds,
          options.sonarrTolerance
        ).accepted
      ) {
        return `Laufzeit außerhalb Toleranz (${Math.round(item.duration / 60)} Min vs. ${effectiveRuntime} Min)`;
      }
    }
  } else if (
    show.seriesType === "anime" &&
    parsed.season === null &&
    parsed.episodes.length === 1 &&
    parseMultiPartNotation(item.title) === null &&
    !/\(\s*\d+\s*\/\s*\d+\s*\)/.test(item.title)
  ) {
    const targetAbsolute = parsed.episodes[0];
    if (targetAbsolute > 0) {
      const animeMatches = show.episodes.filter(
        (candidate) => candidate.absoluteEpisodeNumber === targetAbsolute
      );
      if (animeMatches.length > 1) {
        return `Mehrdeutige absolute Episodennummer ${targetAbsolute} im Serienbestand`;
      }
      if (animeMatches.length === 1) {
        const ep = animeMatches[0]!;
        const coord = `${ep.seasonNumber}:${ep.episodeNumber}`;
        if (show.sonarrBlockedCoordinates?.includes(coord)) {
          return `Episode ${formatEpisodeCode(ep)} wegen Metadaten-Konflikt zwischen TVDB/TMDB und Sonarr gesperrt`;
        }
        const ownRuntime = normalizePositiveRuntime(ep.runtime);
        const effectiveRuntime =
          ownRuntime ??
          (ep.seasonNumber > 0 ? (seasonConsistentRuntimes.get(ep.seasonNumber) ?? null) : null);
        if (effectiveRuntime === null) {
          return "Episode ohne Laufzeitangabe in Sonarr/TVDB (kein sicherer Koordinaten-Match)";
        }
        if (
          !verifiedDurationCheck(
            item.duration,
            effectiveRuntime * 60,
            options.minDurationSeconds,
            options.sonarrTolerance
          ).accepted
        ) {
          return `Laufzeit außerhalb Toleranz (${Math.round(item.duration / 60)} Min vs. ${effectiveRuntime} Min)`;
        }
      } else if (
        show.episodes.some(
          (candidate) =>
            typeof candidate.absoluteEpisodeNumber === "number" &&
            candidate.absoluteEpisodeNumber > 0
        )
      ) {
        return `Absolute Episodennummer ${targetAbsolute} im Sonarr-Serienbestand nicht vorhanden`;
      }
    }
  }

  if (options.season !== undefined && options.episode !== undefined) {
    const requested = show.episodes.find(
      (candidate) =>
        candidate.seasonNumber === options.season && candidate.episodeNumber === options.episode
    );
    if (requested) {
      const ownRuntime = normalizePositiveRuntime(requested.runtime);
      const effectiveRuntime =
        ownRuntime ??
        (requested.seasonNumber > 0
          ? (seasonConsistentRuntimes.get(requested.seasonNumber) ?? null)
          : null);
      if (
        effectiveRuntime !== null &&
        !verifiedDurationCheck(
          item.duration,
          effectiveRuntime * 60,
          options.minDurationSeconds,
          options.sonarrTolerance
        ).accepted
      ) {
        return `Laufzeit außerhalb Toleranz (${Math.round(item.duration / 60)} Min vs. ${effectiveRuntime} Min)`;
      }
    }
  }

  return "Keine eindeutige Episoden- oder Laufzeit-Übereinstimmung gegen den Serienbestand";
}

/**
 * Pure read-only Stage 1–3 series explanation mirroring live matching (`matchSonarrEpisodes`
 * + read-only Stage-3 rulesets with runtime guard) with cause-specific German diagnostics.
 */
export function explainSeries(
  items: readonly ApiResultItem[],
  show: TvdbData,
  options: ExplainSeriesOptions
): MatchExplainCandidate[] {
  const blocked = new Set(show.sonarrBlockedCoordinates ?? []);
  const verified = new Set(show.sonarrVerifiedCoordinates ?? []);
  const activeEpisodes = show.episodes.filter(
    (ep) =>
      (ep.metadataSource === "sonarr" || verified.has(`${ep.seasonNumber}:${ep.episodeNumber}`)) &&
      !blocked.has(`${ep.seasonNumber}:${ep.episodeNumber}`)
  );
  const seasonConsistentRuntimes = buildSeasonConsistentRuntimes(
    activeEpisodes,
    options.sonarrTolerance
  );
  const stage3SeasonCache = new Map<number, Map<number, number>>();
  const stage3TitleIndexCache = new Map<number, ShowConcreteTitleIndex>();

  return items.map((item) => {
    const edition = classifyLanguageEdition(item);
    const policyAllowed = isLanguageEditionVisible(edition, options.languagePolicy);
    const policyReason = explainLanguageRejection(edition, policyAllowed);
    const enrichmentSummary = summarizeEnrichment(
      item,
      edition,
      options.enrichmentByItem.get(item)
    );
    const hasStream = [item.url_video, item.url_video_low, item.url_video_hd].some(
      isRenditionAllowed
    );

    if (!hasStream) {
      const reason = "Kein zulässiger MP4-/HLS-Stream vorhanden";
      return buildExplainCandidate(item, enrichmentSummary, edition, policyAllowed, policyReason, {
        matching: { matched: false, detail: reason },
        verdict: "rejected",
        releaseTitle: null,
        rejectionStage: "stream",
        rejectionReason: reason,
      });
    }

    let matches: MatchedEpisodeInfo[] = matchSonarrEpisodes(
      show,
      [item],
      options.minDurationSeconds,
      options.sonarrTolerance,
      options.languagePolicy,
      true,
      options.ruleTopics
    );
    let matchedViaRuleset = false;
    let stage3RuntimeRejected: { episode: TvdbEpisode; expectedMinutes: number } | null = null;

    if (
      matches.length === 0 &&
      !item.sourceRef &&
      item.duration >= options.minDurationSeconds &&
      !hasMediathekProgrammeBinding(item, show)
    ) {
      const stage3 = evaluateSeriesRulesetsReadOnly(
        item,
        show,
        options.minDurationSeconds,
        options.sonarrTolerance,
        options.matchingStrategy,
        options.matchingThreshold,
        stage3SeasonCache,
        stage3TitleIndexCache
      );
      if (stage3.matched) {
        matches = [stage3.matched];
        matchedViaRuleset = true;
      } else {
        stage3RuntimeRejected = stage3.runtimeRejected;
      }
    }

    const formatMatchedScopeCode = (matched: MatchedEpisodeInfo): string => {
      const scope = matchedEpisodeScope(matched);
      const s = String(scope[0].seasonNumber).padStart(2, "0");
      return `S${s}${scope.map((ep) => `E${String(ep.episodeNumber).padStart(2, "0")}`).join("")}`;
    };

    const filteredMatches =
      options.season !== undefined || options.episode !== undefined
        ? matches.filter((m) =>
            matchedEpisodeScope(m).some(
              (ep) =>
                (options.season === undefined || ep.seasonNumber === options.season) &&
                (options.episode === undefined || ep.episodeNumber === options.episode)
            )
          )
        : matches;

    const best = filteredMatches[0];
    if (!best) {
      const reason =
        matches.length > 0
          ? `Passt zu ${formatMatchedScopeCode(matches[0])}, nicht zur abgefragten Episode`
          : diagnoseSeriesRejection(
              item,
              show,
              options,
              seasonConsistentRuntimes,
              stage3RuntimeRejected
            );
      return buildExplainCandidate(item, enrichmentSummary, edition, policyAllowed, policyReason, {
        matching: { matched: false, detail: reason },
        verdict: "rejected",
        releaseTitle: null,
        rejectionStage: "matching",
        rejectionReason: reason,
      });
    }

    const epCode = formatMatchedScopeCode(best);
    const matchDetail = matchedViaRuleset
      ? `Zugeordnet zu ${epCode} (Ruleset)`
      : `Zugeordnet zu ${epCode}`;
    if (!policyAllowed) {
      return buildExplainCandidate(item, enrichmentSummary, edition, false, policyReason, {
        matching: { matched: true, detail: matchDetail, matchedEpisode: epCode },
        verdict: "rejected",
        releaseTitle: null,
        rejectionStage: "language_policy",
        rejectionReason: policyReason,
      });
    }

    return buildExplainCandidate(item, enrichmentSummary, edition, true, policyReason, {
      matching: { matched: true, detail: matchDetail, matchedEpisode: epCode },
      verdict: "matched",
      releaseTitle: previewReleaseTitle(show.germanName ?? show.name, epCode, item, edition),
      rejectionStage: null,
      rejectionReason: null,
    });
  });
}
