import { isPlaceholderEpisodeTitle } from "@/lib/episode-title";
import { DEFAULT_LANGUAGE_POLICY, type LanguagePolicy } from "@/lib/language-policy";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { classifyLanguageEdition, isLanguageEditionVisible } from "@/lib/language-editions";
import { parseEpisodeFromTitle } from "@/matching/release-title";
import type { ApiResultItem, MatchedEpisodeInfo, TvdbData } from "@/types";
import {
  normalizeEpisodeTitle,
  normalizeEpisodeTitleWithNumbers,
  normalizeMatchText,
  parseMultiPartNotation,
} from "./title-normalize";
import {
  eligibleRenditionUrl,
  hasMediathekProgrammeBinding,
  hasSeriesTopicOwnership,
  matchBoundSourceEpisode,
  seriesMatchMeta,
  sourceProductionYear,
} from "./series-programme";
import {
  buildEpisodeTitleIndexes,
  buildSeasonConsistentRuntimes,
  extractConcreteCandidateTitle,
  hasConcreteTitleConflict,
  lookupTitleMatches,
  matchDailyEpisodeCandidate,
  matchMultiEpisodeCandidate,
  normalizePositiveRuntime,
  type Stage2EpisodeInfo,
} from "./series-episode-helpers";

export { buildSeasonConsistentRuntimes, normalizePositiveRuntime };

export function matchSonarrEpisodes(
  show: TvdbData,
  candidates: ApiResultItem[],
  minimumSeconds: number,
  tolerancePercent: number,
  languagePolicy: LanguagePolicy = DEFAULT_LANGUAGE_POLICY,
  deferLanguageSelection = false,
  ruleTopics: readonly string[] = []
): MatchedEpisodeInfo[] {
  const names = [
    show.name,
    show.germanName,
    ...show.aliases.map((alias) => alias.name),
    ...ruleTopics,
  ]
    .filter((name): name is string => !!name)
    .map(normalizeMatchText);
  const nameSet = new Set(names);
  const blocked = new Set(show.sonarrBlockedCoordinates ?? []);
  const verified = new Set(show.sonarrVerifiedCoordinates ?? []);
  const episodes = show.episodes.filter(
    (episode) =>
      (episode.metadataSource === "sonarr" ||
        verified.has(`${episode.seasonNumber}:${episode.episodeNumber}`)) &&
      !blocked.has(`${episode.seasonNumber}:${episode.episodeNumber}`)
  );

  const seasonConsistentRuntimes = buildSeasonConsistentRuntimes(episodes, tolerancePercent);
  const episodeInfos: Stage2EpisodeInfo[] = episodes.map((episode) => {
    const ownRuntime = normalizePositiveRuntime(episode.runtime);
    const inferredRuntime =
      ownRuntime === null && episode.seasonNumber > 0
        ? (seasonConsistentRuntimes.get(episode.seasonNumber) ?? null)
        : null;
    const allNames = [episode.name, ...(episode.alternateNames ?? [])];
    const hasConcreteName = allNames.some(
      (name) => name.trim() !== "" && !isPlaceholderEpisodeTitle(name, episode.episodeNumber)
    );
    const airedDate = episode.aired ? new Date(episode.aired) : null;
    const validAired = airedDate !== null && !Number.isNaN(airedDate.getTime());
    return {
      episode,
      airedYear: validAired ? airedDate.getUTCFullYear() : null,
      airedDayKey: validAired ? airedDate.toISOString().slice(0, 10) : null,
      isPlaceholder: !hasConcreteName,
      ownRuntime,
      inferredRuntime,
      hasValidRuntime: ownRuntime !== null || inferredRuntime !== null,
    };
  });
  const episodeInfoByRef = new Map(episodeInfos.map((info) => [info.episode, info]));
  let placeholderCount = 0;
  let concreteCount = 0;
  for (const info of episodeInfos) {
    if (info.isPlaceholder) placeholderCount++;
    else concreteCount++;
  }

  // O(1) normalized title indexes avoid O(candidates * episodes) inner loops and millions of
  // per-episode Zod diagnostic parses on large series (e.g. Tatort with 1,300+ episodes).
  const activeTitleIndexes = buildEpisodeTitleIndexes(episodes, names, true);
  let allShowTitleIndexes: ReturnType<typeof buildEpisodeTitleIndexes> | null = null;

  const regular = show.episodes.filter((episode) => episode.seasonNumber > 0);
  const isSingleSeasonComplete =
    regular.length >= 2 &&
    new Set(regular.map((episode) => episode.seasonNumber)).size === 1 &&
    new Set(regular.map((episode) => episode.episodeNumber)).size === regular.length &&
    regular.every(
      (episode) => episode.episodeNumber >= 1 && episode.episodeNumber <= regular.length
    );

  const matches: MatchedEpisodeInfo[] = [];
  for (const candidate of candidates) {
    // Stage 1a: YouTube binding
    if (candidate.sourceRef) {
      if (
        !deferLanguageSelection &&
        !isLanguageEditionVisible(classifyLanguageEdition(candidate), languagePolicy)
      )
        continue;
      const match = matchBoundSourceEpisode(
        candidate,
        { ...show, episodes },
        minimumSeconds,
        tolerancePercent
      );
      if (match) matches.push(match);
      continue;
    }

    // Topic ownership check (exact/alias/rule topic or verified ARTE shared-topic evidence)
    if (!hasSeriesTopicOwnership(candidate, show, ruleTopics, nameSet)) {
      recordDecision("identity", "alias_conflict", "conflicting");
      continue;
    }

    if (
      !deferLanguageSelection &&
      !isLanguageEditionVisible(classifyLanguageEdition(candidate), languagePolicy)
    ) {
      recordDecision("language", "language_excluded", "conflicting");
      continue;
    }

    const item = {
      ...candidate,
      url_video: eligibleRenditionUrl(candidate.url_video),
      url_video_low: eligibleRenditionUrl(candidate.url_video_low),
      url_video_hd: eligibleRenditionUrl(candidate.url_video_hd),
    };
    if (![item.url_video, item.url_video_low, item.url_video_hd].some(Boolean)) {
      recordDecision("rendition", "rendition_unavailable", "unavailable");
      continue;
    }

    // Stage 1b: Explicit curated Mediathek programme binding (e.g. S2019E01->S08E01, E04-E05)
    if (hasMediathekProgrammeBinding(item, show)) {
      const match = matchBoundSourceEpisode(
        item,
        { ...show, episodes },
        minimumSeconds,
        tolerancePercent
      );
      if (match) matches.push(match);
      // A registered programme that changed must NEVER leak into ordinary coordinate matching.
      continue;
    }

    // Stage 2: Canonical episode match
    const parsed = parseEpisodeFromTitle(item.title);
    const multiPart = parseMultiPartNotation(item.title);
    // Generalized (1/6) / `Teil 1 von 6` for single-season series across ALL broadcasters.
    const partMatchesSingleSeason =
      parsed.season === null &&
      multiPart !== null &&
      isSingleSeasonComplete &&
      regular.length === multiPart.total;
    const sourceSeason =
      parsed.season ?? (partMatchesSingleSeason ? regular[0].seasonNumber : null);
    const sourceEpisodes =
      parsed.episodes.length > 0
        ? parsed.episodes
        : partMatchesSingleSeason && multiPart
          ? [multiPart.part]
          : [];

    const sourceYears = [...parsed.episodeName.matchAll(/\b(19\d{2}|20\d{2})\b/g)].map((m) =>
      Number(m[1])
    );
    const cleanedTitle = parsed.episodeName
      .replace(/\s*\((?:klare Sprache|Gebärdensprache)\)\s*$/i, "")
      .replace(/\s*\((?:19|20)\d{2}\)\s*$/, "");
    const title = normalizeEpisodeTitle(cleanedTitle);
    const titleNum = normalizeEpisodeTitleWithNumbers(cleanedTitle);
    const titleMatches = lookupTitleMatches(activeTitleIndexes, title, titleNum);

    // Stage 2a: Consecutive multi-episode broadcasts (`S01E01E02`, `S01E01-E02`)
    if (sourceSeason !== null && sourceEpisodes.length >= 2) {
      const candidateConcreteTitle = extractConcreteCandidateTitle(cleanedTitle, nameSet);
      const multiMatch = matchMultiEpisodeCandidate({
        item,
        show,
        episodeInfos,
        sourceSeason,
        sourceEpisodes,
        sourceYears,
        candidateConcreteTitle,
        titleMatches,
        minimumSeconds,
        tolerancePercent,
      });
      if (multiMatch) matches.push(multiMatch);
      continue;
    }

    let possible: TvdbData["episodes"][number][];
    if (sourceSeason === null && sourceEpisodes.length === 0 && sourceYears.length === 0) {
      possible = [...titleMatches];
      if (possible.length === 0) {
        // Stage 2b: Native daily matching (`seriesType === "daily"` or `seasonNumber > 1950`)
        const dailyMatch = matchDailyEpisodeCandidate({
          item,
          show,
          episodeInfos,
          cleanedTitle,
          normalizedSeriesNames: nameSet,
          titleMatches,
          minimumSeconds,
          tolerancePercent,
        });
        if (dailyMatch) {
          matches.push(dailyMatch);
          continue;
        }
      }
      if (placeholderCount > 0) {
        recordDecision("identity", "identity_missing", "missing", placeholderCount);
      }
      const aliasConflicts = concreteCount - possible.length;
      if (aliasConflicts > 0) {
        recordDecision("identity", "alias_conflict", "conflicting", aliasConflicts);
      }
    } else {
      const productionYear = sourceProductionYear(item);
      let productionTitleMatch: TvdbData["episodes"][number] | null = null;
      if (productionYear !== null && sourceYears.includes(productionYear)) {
        allShowTitleIndexes ??= buildEpisodeTitleIndexes(show.episodes, names, false);
        const allMatches = lookupTitleMatches(allShowTitleIndexes, title, titleNum);
        if (allMatches.size === 1) {
          productionTitleMatch = [...allMatches][0];
        }
      }

      possible = [];
      let coordConflicts = 0;
      let yearConflicts = 0;
      let missingIdentities = 0;
      let aliasConflicts = 0;
      const singleCoordinateCandidate = sourceSeason !== null && sourceEpisodes.length === 1;
      const candidateConcreteTitle = extractConcreteCandidateTitle(
        cleanedTitle,
        nameSet,
        sourceEpisodes[0]
      );

      for (const info of episodeInfos) {
        const { episode, airedYear, isPlaceholder, hasValidRuntime } = info;
        if (sourceSeason !== null && sourceSeason !== episode.seasonNumber) {
          coordConflicts++;
          continue;
        }
        if (
          sourceEpisodes.length > 0 &&
          (sourceEpisodes.length !== 1 || sourceEpisodes[0] !== episode.episodeNumber)
        ) {
          coordConflicts++;
          continue;
        }
        if (
          sourceYears.some(
            (year) =>
              airedYear === null ||
              (year !== airedYear &&
                !(year === productionYear && year < airedYear && productionTitleMatch === episode))
          )
        ) {
          yearConflicts++;
          continue;
        }
        const matchedTitle = !isPlaceholder && titleMatches.has(episode);
        // R3.2 Stage-2 title conflict guard: never let coordinateMatches silently override
        // a clear contradiction between two concrete, non-placeholder episode titles.
        if (
          !matchedTitle &&
          hasConcreteTitleConflict(candidateConcreteTitle, episode, titleMatches)
        ) {
          aliasConflicts++;
          continue;
        }
        const coordinateMatches = singleCoordinateCandidate && hasValidRuntime;
        const identityMatches = matchedTitle || coordinateMatches;
        if (!identityMatches) {
          if (isPlaceholder) missingIdentities++;
          else aliasConflicts++;
          continue;
        }
        possible.push(episode);
      }

      if (coordConflicts > 0) {
        recordDecision("identity", "coordinate_conflict", "conflicting", coordConflicts);
      }
      if (yearConflicts > 0) {
        recordDecision("identity", "year_conflict", "conflicting", yearConflicts);
      }
      if (missingIdentities > 0) {
        recordDecision("identity", "identity_missing", "missing", missingIdentities);
      }
      if (aliasConflicts > 0) {
        recordDecision("identity", "alias_conflict", "conflicting", aliasConflicts);
      }
    }

    if (possible.length !== 1) {
      // If a dated daily title carried a 4-digit year (`sourceYears.length > 0`, e.g. "heute-show vom 7.6.2024"),
      // fall through to native Stage-2 daily matching before giving up.
      if (sourceSeason === null && sourceEpisodes.length === 0) {
        const dailyMatch = matchDailyEpisodeCandidate({
          item,
          show,
          episodeInfos,
          cleanedTitle,
          normalizedSeriesNames: nameSet,
          titleMatches,
          minimumSeconds,
          tolerancePercent,
        });
        if (dailyMatch) {
          matches.push(dailyMatch);
          continue;
        }
      }
      recordDecision(
        "identity",
        possible.length > 1 ? "identity_ambiguous" : "identity_missing",
        possible.length > 1 ? "conflicting" : "missing"
      );
      continue;
    }

    recordDecision("identity", "identity_verified", "proven");
    const episode = possible[0];
    const matchedInfo = episodeInfoByRef.get(episode);
    const matchedByTitle = Boolean(
      matchedInfo && !matchedInfo.isPlaceholder && titleMatches.has(episode)
    );
    // Apply intra-season inferred runtime only when the episode lacks its own positive runtime
    // and relied on coordinate matching (never reject an exact title match on a longer finale).
    const effectiveRuntime =
      matchedInfo?.ownRuntime ?? (matchedByTitle ? null : (matchedInfo?.inferredRuntime ?? null));
    const durationOk = verifiedDurationCheck(
      item.duration,
      effectiveRuntime === null ? null : effectiveRuntime * 60,
      minimumSeconds,
      tolerancePercent
    ).accepted;
    recordDecision(
      "runtime",
      !durationOk
        ? "runtime_outside_tolerance"
        : effectiveRuntime !== null
          ? "runtime_verified"
          : "runtime_missing",
      !durationOk ? "conflicting" : effectiveRuntime !== null ? "proven" : "missing"
    );
    if (!durationOk) continue;

    matches.push({
      episode,
      item,
      showName: show.germanName || show.name,
      releaseShowName: show.sonarrReleaseName,
      matchedTitle: item.title,
      tvdbId: show.id,
      ...seriesMatchMeta(show),
    });
  }
  return matches;
}
