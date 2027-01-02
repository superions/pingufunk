import { isPlaceholderEpisodeTitle } from "@/lib/episode-title";
import { formatBerlinCalendarDate, parseGermanDate } from "@/lib/german-date";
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

/** Normalize an episode runtime to a positive finite minute count, or `null` when absent/zero. */
export function normalizePositiveRuntime(runtime: number | null | undefined): number | null {
  return runtime !== null && runtime !== undefined && Number.isFinite(runtime) && runtime > 0
    ? runtime
    : null;
}

/**
 * Derive strictly intra-season expected runtimes (minutes) for homogeneous regular seasons
 * (`seasonNumber > 0`, never specials or cross-season averages).
 * A season yields its median runtime ONLY when every known positive episode runtime in that
 * exact season lies within `tolerancePercent` of the median, keeping mixed-format seasons
 * (e.g. 44-min two-parters vs 88-min feature cuts) fail-closed.
 */
export function buildSeasonConsistentRuntimes(
  episodes: ReadonlyArray<{ seasonNumber: number; runtime: number | null }>,
  tolerancePercent: number
): Map<number, number> {
  const bySeason = new Map<number, number[]>();
  for (const episode of episodes) {
    if (episode.seasonNumber <= 0) continue;
    const rt = normalizePositiveRuntime(episode.runtime);
    if (rt === null) continue;
    let list = bySeason.get(episode.seasonNumber);
    if (!list) {
      list = [];
      bySeason.set(episode.seasonNumber, list);
    }
    list.push(rt);
  }

  const consistent = new Map<number, number>();
  for (const [seasonNumber, runtimes] of bySeason) {
    const sorted = [...runtimes].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median =
      sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
    const allWithinTolerance = sorted.every(
      (rt) => verifiedDurationCheck(rt * 60, median * 60, 0, tolerancePercent).accepted
    );
    if (allWithinTolerance) {
      consistent.set(seasonNumber, median);
    }
  }
  return consistent;
}

function addTitleIndexKey(
  index: Map<string, Set<TvdbData["episodes"][number]>>,
  key: string,
  episode: TvdbData["episodes"][number]
): void {
  let bucket = index.get(key);
  if (!bucket) {
    bucket = new Set();
    index.set(key, bucket);
  }
  bucket.add(episode);
}

const GENERIC_PART_OR_EPISODE_PATTERN =
  /^(?:teil|part|folge|episode|kapitel|chapter)\s+\d+(?:\s*(?:von|of)\s*\d+)?$/i;

function isGenericEpisodeSegment(raw: string, normalizedWithNumbers: string): boolean {
  return (
    isPlaceholderEpisodeTitle(raw) || GENERIC_PART_OR_EPISODE_PATTERN.test(normalizedWithNumbers)
  );
}

function buildEpisodeTitleIndexes(
  targetEpisodes: readonly TvdbData["episodes"][number][],
  names: readonly string[],
  skipPlaceholders: boolean
) {
  const byTitle = new Map<string, Set<TvdbData["episodes"][number]>>();
  const byTitleNum = new Map<string, Set<TvdbData["episodes"][number]>>();
  const addTarget = (
    index: Map<string, Set<TvdbData["episodes"][number]>>,
    episode: TvdbData["episodes"][number],
    target: string,
    targetTail: string,
    includeTail: boolean
  ) => {
    if ([...target].length < 3) return;
    addTitleIndexKey(index, target, episode);
    const hasTail = includeTail && [...targetTail].length >= 3;
    if (hasTail) addTitleIndexKey(index, targetTail, episode);
    for (const name of names) {
      addTitleIndexKey(index, `${name}: ${target}`, episode);
      addTitleIndexKey(index, `${name} - ${target}`, episode);
      if (hasTail) {
        addTitleIndexKey(index, `${name}: ${targetTail}`, episode);
        addTitleIndexKey(index, `${name} - ${targetTail}`, episode);
      }
    }
  };

  for (const episode of targetEpisodes) {
    const candidateNames = [episode.name, ...(episode.alternateNames ?? [])];
    for (const candidateName of candidateNames) {
      if (!candidateName.trim()) continue;
      if (skipPlaceholders && isPlaceholderEpisodeTitle(candidateName, episode.episodeNumber)) {
        continue;
      }
      const full = normalizeEpisodeTitle(candidateName);
      const fullNum = normalizeEpisodeTitleWithNumbers(candidateName);
      const rawTail = candidateName
        .split(/\s*[:–—|]\s*|\s+-\s+/)
        .at(-1)!
        .trim();
      const tail = full.split(/\s*[:–—|]\s*|\s+-\s+/).at(-1)!;
      const tailNum = fullNum.split(/\s*[:–—|]\s*|\s+-\s+/).at(-1)!;
      const includeTail = !skipPlaceholders || !isGenericEpisodeSegment(rawTail, tailNum);
      addTarget(byTitle, episode, full, tail, includeTail);
      addTarget(byTitleNum, episode, fullNum, tailNum, includeTail);
    }
  }

  return { byTitle, byTitleNum };
}

export interface ShowConcreteTitleIndex {
  nameSet: Set<string>;
  indexes: ReturnType<typeof buildEpisodeTitleIndexes>;
}

/** Build a concrete episode-title index across all episodes of a show (skipping placeholders). */
export function buildShowConcreteTitleIndex(
  show: TvdbData,
  ruleTopics: readonly string[] = []
): ShowConcreteTitleIndex {
  const names = [
    show.name,
    show.germanName,
    ...show.aliases.map((alias) => alias.name),
    ...ruleTopics,
  ]
    .filter((name): name is string => !!name)
    .map(normalizeMatchText);
  return {
    nameSet: new Set(names),
    indexes: buildEpisodeTitleIndexes(show.episodes, names, true),
  };
}

/**
 * Return true when a candidate's non-generic episode title unambiguously names a DIFFERENT
 * concrete episode of the same show (preventing misnumbered broadcaster SxxExx coordinates
 * from silently overwriting another episode in Stage 2 or Stage 3).
 */
export function candidateContradictsOtherShowEpisode(
  rawEpisodeName: string,
  targetEpisode: TvdbData["episodes"][number],
  showIndex: ShowConcreteTitleIndex
): boolean {
  const cleanedTitle = rawEpisodeName
    .replace(/\s*\((?:klare Sprache|Gebärdensprache)\)\s*$/i, "")
    .replace(/\s*\((?:19|20)\d{2}\)\s*$/, "");
  const title = normalizeEpisodeTitle(cleanedTitle);
  if (!title) return false;
  if (showIndex.nameSet.has(normalizeMatchText(cleanedTitle))) return false;
  const titleNum = normalizeEpisodeTitleWithNumbers(cleanedTitle);
  if (isGenericEpisodeSegment(cleanedTitle, titleNum)) return false;
  const knownMatches = lookupTitleMatches(showIndex.indexes, title, titleNum);
  return knownMatches.size > 0 && !knownMatches.has(targetEpisode);
}

function lookupTitleMatches(
  indexes: ReturnType<typeof buildEpisodeTitleIndexes>,
  title: string,
  titleNum: string
): Set<TvdbData["episodes"][number]> {
  const matched = new Set<TvdbData["episodes"][number]>();
  const exact = indexes.byTitle.get(title);
  if (exact) {
    for (const episode of exact) matched.add(episode);
  }
  const exactNum = indexes.byTitleNum.get(titleNum);
  if (exactNum) {
    for (const episode of exactNum) matched.add(episode);
  }
  return matched;
}

function extractExplicitCalendarDate(title: string): string | null {
  const candidates: string[] = [];
  const isoMatches = title.matchAll(/\b((?:19|20)\d{2}-\d{2}-\d{2})\b/g);
  for (const m of isoMatches) candidates.push(m[1]);
  const dotMatches = title.matchAll(/\b(\d{1,2}\.\d{1,2}\.(?:19|20)\d{2})\b/g);
  for (const m of dotMatches) candidates.push(m[1]);
  const monthMatches = title.matchAll(
    /\b(\d{1,2}\.\s*(?:Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember)\s+(?:19|20)\d{2})\b/gi
  );
  for (const m of monthMatches) candidates.push(m[1]);

  const parsedDays = new Set<string>();
  for (const raw of candidates) {
    const parsed = parseGermanDate(raw);
    if (parsed) parsedDays.add(parsed.toISOString().slice(0, 10));
  }
  // Fail closed if conflicting dates appear in the same title.
  return parsedDays.size === 1 ? [...parsedDays][0] : null;
}

function episodeAiredCalendarDays(aired: Date | string | null | undefined): string[] {
  if (!aired) return [];
  const date = aired instanceof Date ? aired : new Date(aired);
  if (!Number.isFinite(date.getTime())) return [];
  const utcDay = date.toISOString().slice(0, 10);
  const berlinDay = formatBerlinCalendarDate(date);
  return utcDay === berlinDay ? [utcDay] : [utcDay, berlinDay];
}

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
  const episodeInfos = episodes.map((episode) => {
    const ownRuntime = normalizePositiveRuntime(episode.runtime);
    const inferredRuntime =
      ownRuntime === null && episode.seasonNumber > 0
        ? (seasonConsistentRuntimes.get(episode.seasonNumber) ?? null)
        : null;
    const allNames = [episode.name, ...(episode.alternateNames ?? [])];
    const hasConcreteName = allNames.some(
      (name) => name.trim() !== "" && !isPlaceholderEpisodeTitle(name, episode.episodeNumber)
    );
    return {
      episode,
      airedYear: episode.aired ? new Date(episode.aired).getUTCFullYear() : null,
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
  let allShowConcreteTitleIndexes: ReturnType<typeof buildEpisodeTitleIndexes> | null = null;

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

    // Stage 2a: Verified consecutive double-episode match (`S01E01E02` / `S01E01-E02` / `1x01-02`)
    if (
      sourceSeason !== null &&
      sourceEpisodes.length === 2 &&
      sourceEpisodes[1] === sourceEpisodes[0] + 1
    ) {
      const ep1Info = episodeInfos.find(
        (info) =>
          info.episode.seasonNumber === sourceSeason &&
          info.episode.episodeNumber === sourceEpisodes[0]
      );
      const ep2Info = episodeInfos.find(
        (info) =>
          info.episode.seasonNumber === sourceSeason &&
          info.episode.episodeNumber === sourceEpisodes[1]
      );
      if (ep1Info && ep2Info) {
        const yearConflict = sourceYears.some(
          (year) =>
            (ep1Info.airedYear === null || year !== ep1Info.airedYear) &&
            (ep2Info.airedYear === null || year !== ep2Info.airedYear)
        );
        const rt1 = ep1Info.ownRuntime ?? ep1Info.inferredRuntime;
        const rt2 = ep2Info.ownRuntime ?? ep2Info.inferredRuntime;
        let contradictsOther = false;
        if (
          title &&
          !nameSet.has(normalizeMatchText(cleanedTitle)) &&
          !isGenericEpisodeSegment(cleanedTitle, titleNum)
        ) {
          allShowConcreteTitleIndexes ??= buildEpisodeTitleIndexes(show.episodes, names, true);
          const knownMatches = lookupTitleMatches(allShowConcreteTitleIndexes, title, titleNum);
          contradictsOther =
            knownMatches.size > 0 &&
            !knownMatches.has(ep1Info.episode) &&
            !knownMatches.has(ep2Info.episode);
        }
        if (!yearConflict && !contradictsOther && rt1 !== null && rt2 !== null) {
          const combinedRuntimeSec = (rt1 + rt2) * 60;
          const durationOk = verifiedDurationCheck(
            item.duration,
            combinedRuntimeSec,
            minimumSeconds,
            tolerancePercent
          ).accepted;
          recordDecision("identity", "identity_verified", "proven");
          recordDecision(
            "runtime",
            durationOk ? "runtime_verified" : "runtime_outside_tolerance",
            durationOk ? "proven" : "conflicting"
          );
          if (durationOk) {
            matches.push({
              episode: ep1Info.episode,
              pairedEpisodes: [ep1Info.episode, ep2Info.episode],
              item,
              showName: show.germanName || show.name,
              releaseShowName: show.sonarrReleaseName,
              matchedTitle: item.title,
              tvdbId: show.id,
              ...seriesMatchMeta(show),
            });
          }
          continue;
        }
      }
      recordDecision("identity", "coordinate_conflict", "conflicting");
      continue;
    }

    // Stage 2b: Native daily airdate match (`show.seriesType === "daily"`) via explicit title date
    if (show.seriesType === "daily" && sourceSeason === null && sourceEpisodes.length === 0) {
      const explicitDate = extractExplicitCalendarDate(item.title);
      if (explicitDate) {
        const dailyMatches = episodeInfos.filter((info) =>
          episodeAiredCalendarDays(info.episode.aired).includes(explicitDate)
        );
        if (dailyMatches.length === 1) {
          const matchedDaily = dailyMatches[0];
          const effectiveRuntime = matchedDaily.ownRuntime ?? matchedDaily.inferredRuntime;
          const durationOk = verifiedDurationCheck(
            item.duration,
            effectiveRuntime === null ? null : effectiveRuntime * 60,
            minimumSeconds,
            tolerancePercent
          ).accepted;
          recordDecision("identity", "identity_verified", "proven");
          recordDecision(
            "runtime",
            !durationOk
              ? "runtime_outside_tolerance"
              : effectiveRuntime !== null
                ? "runtime_verified"
                : "runtime_missing",
            !durationOk ? "conflicting" : effectiveRuntime !== null ? "proven" : "missing"
          );
          if (durationOk) {
            matches.push({
              episode: matchedDaily.episode,
              item,
              showName: show.germanName || show.name,
              releaseShowName: show.sonarrReleaseName,
              matchedTitle: item.title,
              tvdbId: show.id,
              ...seriesMatchMeta(show),
            });
          }
          continue;
        }
      }
    }

    // Stage 2c: Native anime absolute episode match (`show.seriesType === "anime"`) via
    // episode-only numbers (`Folge 42`, `Episode 105`) backed by Sonarr `absoluteEpisodeNumber`.
    // Never interpret seasonal fraction/multi-part markers (`(1/12)`, `Teil 1 von 12`) as absolute numbers.
    if (
      show.seriesType === "anime" &&
      sourceSeason === null &&
      sourceEpisodes.length === 1 &&
      multiPart === null &&
      !/\(\s*\d+\s*\/\s*\d+\s*\)/.test(item.title)
    ) {
      const targetAbsolute = sourceEpisodes[0];
      const animeMatches =
        targetAbsolute > 0
          ? episodeInfos.filter((info) => info.episode.absoluteEpisodeNumber === targetAbsolute)
          : [];
      if (animeMatches.length === 1) {
        const matchedAnime = animeMatches[0];
        const yearConflict = sourceYears.some(
          (year) => matchedAnime.airedYear === null || year !== matchedAnime.airedYear
        );
        const titleMatched = !matchedAnime.isPlaceholder && titleMatches.has(matchedAnime.episode);
        let contradictsOther = false;
        if (
          !titleMatched &&
          title &&
          !nameSet.has(normalizeMatchText(cleanedTitle)) &&
          !isGenericEpisodeSegment(cleanedTitle, titleNum)
        ) {
          allShowConcreteTitleIndexes ??= buildEpisodeTitleIndexes(show.episodes, names, true);
          const knownMatches = lookupTitleMatches(allShowConcreteTitleIndexes, title, titleNum);
          contradictsOther = knownMatches.size > 0 && !knownMatches.has(matchedAnime.episode);
        }
        if (yearConflict || contradictsOther) {
          recordDecision(
            "identity",
            yearConflict ? "year_conflict" : "alias_conflict",
            "conflicting"
          );
          continue;
        }
        if (!titleMatched && !matchedAnime.hasValidRuntime) {
          recordDecision("runtime", "runtime_missing", "missing");
          continue;
        }
        // Apply intra-season inferred runtime only when the episode lacks its own positive
        // runtime and relied on coordinate matching (never reject an exact title match on a longer finale).
        const effectiveRuntime =
          matchedAnime.ownRuntime ?? (titleMatched ? null : matchedAnime.inferredRuntime);
        const durationOk = verifiedDurationCheck(
          item.duration,
          effectiveRuntime === null ? null : effectiveRuntime * 60,
          minimumSeconds,
          tolerancePercent
        ).accepted;
        recordDecision("identity", "identity_verified", "proven");
        recordDecision(
          "runtime",
          !durationOk
            ? "runtime_outside_tolerance"
            : effectiveRuntime !== null
              ? "runtime_verified"
              : "runtime_missing",
          !durationOk ? "conflicting" : effectiveRuntime !== null ? "proven" : "missing"
        );
        if (durationOk) {
          matches.push({
            episode: matchedAnime.episode,
            item,
            showName: show.germanName || show.name,
            releaseShowName: show.sonarrReleaseName,
            matchedTitle: item.title,
            tvdbId: show.id,
            ...seriesMatchMeta(show),
          });
        }
        continue;
      }
      if (
        animeMatches.length > 1 ||
        episodeInfos.some(
          (info) =>
            typeof info.episode.absoluteEpisodeNumber === "number" &&
            info.episode.absoluteEpisodeNumber > 0
        )
      ) {
        recordDecision("identity", "coordinate_conflict", "conflicting");
        continue;
      }
    }

    let possible: TvdbData["episodes"][number][];
    if (sourceSeason === null && sourceEpisodes.length === 0 && sourceYears.length === 0) {
      possible = [...titleMatches];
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
      const candidateTitleIsShowName = nameSet.has(normalizeMatchText(cleanedTitle));
      const candidateTitleIsGeneric = isGenericEpisodeSegment(cleanedTitle, titleNum);
      let knownShowTitleMatches: Set<TvdbData["episodes"][number]> | null = null;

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
        const titleMatched = !isPlaceholder && titleMatches.has(episode);
        // Never let broadcaster coordinates override a concrete title that belongs to another
        // episode of the same show, while preserving cross-language coordinate matches and
        // generic part/episode markers ("Teil 1", "Folge 1").
        let titleContradictsAnotherEpisode = false;
        if (
          !titleMatched &&
          singleCoordinateCandidate &&
          hasValidRuntime &&
          title &&
          !candidateTitleIsShowName &&
          !candidateTitleIsGeneric
        ) {
          if (knownShowTitleMatches === null) {
            allShowConcreteTitleIndexes ??= buildEpisodeTitleIndexes(show.episodes, names, true);
            knownShowTitleMatches = lookupTitleMatches(
              allShowConcreteTitleIndexes,
              title,
              titleNum
            );
          }
          titleContradictsAnotherEpisode =
            knownShowTitleMatches.size > 0 && !knownShowTitleMatches.has(episode);
        }
        const coordinateMatches =
          singleCoordinateCandidate && hasValidRuntime && !titleContradictsAnotherEpisode;
        const identityMatches = titleMatched || coordinateMatches;
        if (!identityMatches) {
          if (isPlaceholder && !titleContradictsAnotherEpisode) missingIdentities++;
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

// ---------- Stage 3: Ruleset Matching (only for items not already claimed by Stage 1/2) ----------
