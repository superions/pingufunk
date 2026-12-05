import { isPlaceholderEpisodeTitle } from "@/lib/episode-title";
import { DEFAULT_LANGUAGE_POLICY, type LanguagePolicy } from "@/lib/language-policy";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import { classifyLanguageEdition, isLanguageEditionVisible } from "@/lib/language-editions";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/lib/ruleset-identity";
import { arteVideoId } from "@/sources/arte";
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
  matchBoundSourceEpisode,
  seriesMatchMeta,
  sourceProductionYear,
} from "./series-programme";

export function matchSonarrEpisodes(
  show: TvdbData,
  candidates: ApiResultItem[],
  minimumSeconds: number,
  tolerancePercent: number,
  languagePolicy: LanguagePolicy = DEFAULT_LANGUAGE_POLICY,
  hlsEnabled = false,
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
  const blocked = new Set(show.sonarrBlockedCoordinates ?? []);
  const verified = new Set(show.sonarrVerifiedCoordinates ?? []);
  const episodes = show.episodes.filter(
    (episode) =>
      (episode.metadataSource === "sonarr" ||
        verified.has(`${episode.seasonNumber}:${episode.episodeNumber}`)) &&
      !blocked.has(`${episode.seasonNumber}:${episode.episodeNumber}`)
  );

  const episodeTitles = new Map(
    show.episodes.map((episode) => {
      const full = normalizeEpisodeTitle(episode.name);
      const fullNum = normalizeEpisodeTitleWithNumbers(episode.name);
      return [
        episode,
        {
          full,
          fullNum,
          tail: full.split(/\s*[:–—|]\s*|\s+-\s+/).at(-1)!,
          tailNum: fullNum.split(/\s*[:–—|]\s*|\s+-\s+/).at(-1)!,
        },
      ] as const;
    })
  );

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

    // Topic ownership check (exact/alias topic or verified ARTE shared-topic evidence)
    if (!(
      names.includes(normalizeMatchText(candidate.topic)) ||
      (isSharedSeriesTopic(candidate.topic) &&
        candidate.arteVerifiedVideoId &&
        candidate.arteVerifiedVideoId === arteVideoId(candidate.url_website) &&
        hasSharedTopicSeriesEvidence(candidate, show))
    )) {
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
      url_video: eligibleRenditionUrl(candidate.url_video, hlsEnabled),
      url_video_low: eligibleRenditionUrl(candidate.url_video_low, hlsEnabled),
      url_video_hd: eligibleRenditionUrl(candidate.url_video_hd, hlsEnabled),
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

    const hasMatchingTitle = (episode: TvdbData["episodes"][number]): boolean => {
      const { full, fullNum, tail, tailNum } = episodeTitles.get(episode)!;
      const matchesExactOrPrefixed = (cand: string, target: string, targetTail: string) =>
        [...target].length >= 3 &&
        (cand === target ||
          ([...targetTail].length >= 3 && cand === targetTail) ||
          names.some(
            (name) =>
              cand === `${name}: ${target}` ||
              cand === `${name} - ${target}` ||
              ([...targetTail].length >= 3 &&
                (cand === `${name}: ${targetTail}` || cand === `${name} - ${targetTail}`))
          ));
      return (
        matchesExactOrPrefixed(title, full, tail) ||
        matchesExactOrPrefixed(titleNum, fullNum, tailNum)
      );
    };

    const productionYear = sourceProductionYear(item);
    const productionTitleMatches =
      productionYear !== null && sourceYears.includes(productionYear)
        ? show.episodes.filter(hasMatchingTitle)
        : [];

    const possible = episodes.filter((episode) => {
      if (sourceSeason !== null && sourceSeason !== episode.seasonNumber) {
        recordDecision("identity", "coordinate_conflict", "conflicting");
        return false;
      }
      if (
        sourceEpisodes.length > 0 &&
        (sourceEpisodes.length !== 1 || sourceEpisodes[0] !== episode.episodeNumber)
      ) {
        recordDecision("identity", "coordinate_conflict", "conflicting");
        return false;
      }
      if (
        sourceYears.some(
          (year) =>
            !episode.aired ||
            (year !== new Date(episode.aired).getUTCFullYear() &&
              !(
                year === productionYear &&
                year < new Date(episode.aired).getUTCFullYear() &&
                productionTitleMatches.length === 1 &&
                productionTitleMatches[0] === episode
              ))
        )
      ) {
        recordDecision("identity", "year_conflict", "conflicting");
        return false;
      }
      const genericMetadataTitle = isPlaceholderEpisodeTitle(episode.name, episode.episodeNumber);
      const coordinateMatches =
        sourceSeason !== null &&
        sourceEpisodes.length === 1 &&
        episode.runtime !== null &&
        Number.isFinite(episode.runtime) &&
        episode.runtime > 0;
      const identityMatches =
        (!genericMetadataTitle && hasMatchingTitle(episode)) || coordinateMatches;
      if (!identityMatches) {
        recordDecision(
          "identity",
          genericMetadataTitle ? "identity_missing" : "alias_conflict",
          genericMetadataTitle ? "missing" : "conflicting"
        );
      }
      return identityMatches;
    });

    if (possible.length !== 1) {
      recordDecision(
        "identity",
        possible.length > 1 ? "identity_ambiguous" : "identity_missing",
        possible.length > 1 ? "conflicting" : "missing"
      );
      continue;
    }

    recordDecision("identity", "identity_verified", "proven");
    const episode = possible[0];
    const durationOk = verifiedDurationCheck(
      item.duration,
      episode.runtime === null ? null : episode.runtime * 60,
      minimumSeconds,
      tolerancePercent
    ).accepted;
    recordDecision(
      "runtime",
      !durationOk
        ? "runtime_outside_tolerance"
        : episode.runtime
          ? "runtime_verified"
          : "runtime_missing",
      !durationOk ? "conflicting" : episode.runtime ? "proven" : "missing"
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

// ---------- Stage 3: Ruleset Matching (only for items not already claimed by Stage 1/2) ----------
