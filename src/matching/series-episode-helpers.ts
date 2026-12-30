import { isPlaceholderEpisodeTitle } from "@/lib/episode-title";
import { extractGermanDateFromText, resolveFallbackAirDate } from "@/lib/german-date";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { recordDecision } from "@/lib/decision-diagnostics-runtime";
import type { ApiResultItem, MatchedEpisodeInfo, TvdbData, TvdbEpisode } from "@/types";
import {
  normalizeEpisodeTitle,
  normalizeEpisodeTitleWithNumbers,
  normalizeMatchText,
} from "./title-normalize";
import { seriesMatchMeta } from "./series-programme";

export interface Stage2EpisodeInfo {
  episode: TvdbEpisode;
  airedYear: number | null;
  airedDayKey: string | null;
  isPlaceholder: boolean;
  ownRuntime: number | null;
  inferredRuntime: number | null;
  hasValidRuntime: boolean;
}

/** Normalize an episode runtime to a positive finite minute count, or `null` when absent/zero. */
export function normalizePositiveRuntime(runtime: number | null | undefined): number | null {
  return runtime !== null && runtime !== undefined && Number.isFinite(runtime) && runtime > 0
    ? runtime
    : null;
}

function medianOfSorted(sorted: readonly number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Derive strictly intra-season expected runtimes (minutes) for homogeneous regular seasons
 * (`seasonNumber > 0`, never specials or cross-season averages).
 * Uses an outlier-resistant trimmed median on seasons with >= 4 known runtimes so a single
 * double-length finale does not disable runtime inference for the entire season, while keeping
 * genuinely mixed-format seasons (e.g. `[44, 88]` or `[44, 44, 88, 88]`) strictly fail-closed.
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
    const rawMedian = medianOfSorted(sorted);
    const inliers = sorted.filter(
      (rt) => verifiedDurationCheck(rt * 60, rawMedian * 60, 0, tolerancePercent).accepted
    );
    if (inliers.length === sorted.length) {
      consistent.set(seasonNumber, rawMedian);
      continue;
    }
    // Seasons with 2-3 episodes require 100% agreement; >= 4 episodes tolerate at most 20%
    // outliers (e.g. 1 long season finale out of 5+ episodes).
    const outlierCount = sorted.length - inliers.length;
    if (
      sorted.length >= 4 &&
      inliers.length / sorted.length >= 0.8 &&
      outlierCount <= Math.max(1, Math.floor(sorted.length * 0.2))
    ) {
      consistent.set(seasonNumber, medianOfSorted(inliers));
    }
  }
  return consistent;
}

function addTitleIndexKey(
  index: Map<string, Set<TvdbEpisode>>,
  key: string,
  episode: TvdbEpisode
): void {
  let bucket = index.get(key);
  if (!bucket) {
    bucket = new Set();
    index.set(key, bucket);
  }
  bucket.add(episode);
}

export function buildEpisodeTitleIndexes(
  targetEpisodes: readonly TvdbEpisode[],
  names: readonly string[],
  skipPlaceholders: boolean
) {
  const byTitle = new Map<string, Set<TvdbEpisode>>();
  const byTitleNum = new Map<string, Set<TvdbEpisode>>();
  const addTarget = (
    index: Map<string, Set<TvdbEpisode>>,
    episode: TvdbEpisode,
    target: string,
    targetTail: string
  ) => {
    if ([...target].length < 3) return;
    addTitleIndexKey(index, target, episode);
    const hasTail = [...targetTail].length >= 3;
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
      const tail = full.split(/\s*[:–—|]\s*|\s+-\s+/).at(-1)!;
      const tailNum = fullNum.split(/\s*[:–—|]\s*|\s+-\s+/).at(-1)!;
      addTarget(byTitle, episode, full, tail);
      addTarget(byTitleNum, episode, fullNum, tailNum);
    }
  }

  return { byTitle, byTitleNum };
}

export function lookupTitleMatches(
  indexes: ReturnType<typeof buildEpisodeTitleIndexes>,
  title: string,
  titleNum: string
): Set<TvdbEpisode> {
  const matched = new Set<TvdbEpisode>();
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

const TITLE_STOPWORDS = new Set([
  "der",
  "die",
  "das",
  "dem",
  "den",
  "des",
  "ein",
  "eine",
  "einer",
  "einem",
  "einen",
  "und",
  "oder",
  "mit",
  "von",
  "vom",
  "fuer",
  "aus",
  "auf",
  "bei",
  "the",
  "and",
  "for",
  "teil",
  "folge",
  "episode",
  "part",
]);

function significantTitleTokens(value: string): string[] {
  return [
    ...new Set(
      normalizeEpisodeTitleWithNumbers(value)
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .split(/\s+/)
        .filter((token) => token.length >= 3 && !TITLE_STOPWORDS.has(token))
    ),
  ];
}

/**
 * Strip series name prefixes and generic markers from a parsed candidate episode title.
 * Returns `null` when the candidate carries no concrete episode title of its own (e.g. only
 * the show title, `"Folge 3"`, `"Teil 1"`, or a date marker).
 */
export function extractConcreteCandidateTitle(
  cleanedTitle: string,
  normalizedSeriesNames: ReadonlySet<string>,
  episodeNumber?: number
): string | null {
  let candidate = cleanedTitle
    .replace(/\b(?:vom\s+)?\d{1,2}\.\s*[A-Za-zÄÖÜäöüß]+\s+\d{4}\b/giu, "")
    .replace(/\b(?:vom\s+)?\d{1,2}\.\d{1,2}\.\d{4}\b/gi, "")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, "")
    .replace(/\(\s*\d+\s*\/\s*\d+\s*\)/g, "")
    .replace(/\bTeil\s+\d{1,3}\s+von\s+\d{1,3}\b/gi, "")
    .replace(/^[\s:–—\-|]+|[\s:–—\-|]+$/g, "")
    .trim();

  if (!candidate) return null;
  let norm = normalizeMatchText(candidate);
  if (normalizedSeriesNames.has(norm)) return null;

  // Strip leading `${seriesName}: ...` or `${seriesName} - ...` separator prefix.
  const sepMatch = /^(.+?)(?:\s*[:–—|]\s*|\s+-\s+)(.+)$/.exec(candidate);
  if (sepMatch && normalizedSeriesNames.has(normalizeMatchText(sepMatch[1]))) {
    candidate = sepMatch[2].trim();
    norm = normalizeMatchText(candidate);
    if (!candidate || normalizedSeriesNames.has(norm)) return null;
  }

  if ([...norm].length < 3) return null;
  if (isPlaceholderEpisodeTitle(candidate, episodeNumber)) return null;
  if (/^(?:folge|episode|teil|part)\s*\d+(?:\s*[-–+&/,]\s*\d+)*$/i.test(candidate)) return null;
  return candidate;
}

/**
 * Determine whether a candidate's concrete episode title clearly contradicts a metadata episode's
 * concrete title(s). Prevents `coordinateMatches` (S/E + runtime) or daily dates from overriding
 * an explicit title contradiction when both sides carry concrete non-placeholder titles.
 */
export function hasConcreteTitleConflict(
  candidateConcreteTitle: string | null,
  episode: TvdbEpisode,
  titleMatches: ReadonlySet<TvdbEpisode>
): boolean {
  // If the candidate's title directly matches a DIFFERENT episode in the same show, always reject.
  if (titleMatches.size > 0 && !titleMatches.has(episode)) return true;
  if (!candidateConcreteTitle) return false;
  if (titleMatches.has(episode)) return false;

  const episodeConcreteNames = [episode.name, ...(episode.alternateNames ?? [])].filter(
    (name) => name.trim() !== "" && !isPlaceholderEpisodeTitle(name, episode.episodeNumber)
  );
  if (episodeConcreteNames.length === 0) return false;

  const normCand = normalizeEpisodeTitleWithNumbers(candidateConcreteTitle);
  const candTokens = significantTitleTokens(candidateConcreteTitle);

  for (const epName of episodeConcreteNames) {
    const normEp = normalizeEpisodeTitleWithNumbers(epName);
    const epTail = normEp
      .split(/\s*[:–—|]\s*|\s+-\s+/)
      .at(-1)!
      .trim();
    if (normCand === normEp || (epTail.length >= 2 && normCand === epTail)) {
      return false;
    }
    // Very short metadata titles like "IQ" cannot be disproved by token overlap alone.
    if ([...normEp].length < 3) return false;

    const epTokens = significantTitleTokens(epTail.length >= 3 ? epTail : epName);
    if (candTokens.length === 0 || epTokens.length === 0) continue;

    const epTokenSet = new Set(epTokens);
    const shared = candTokens.filter((token) => epTokenSet.has(token)).length;
    const minLen = Math.min(candTokens.length, epTokens.length);
    if (shared > 0 && shared / minLen >= 0.5) return false;
  }

  return true;
}

/**
 * Match consecutive multi-episode broadcasts (`S01E01E02`, `S01E01-E02`) directly in Stage 2
 * against the combined sum runtime of all consecutive episodes in the range.
 */
export function matchMultiEpisodeCandidate(params: {
  item: ApiResultItem;
  show: TvdbData;
  episodeInfos: readonly Stage2EpisodeInfo[];
  sourceSeason: number;
  sourceEpisodes: readonly number[];
  sourceYears: readonly number[];
  candidateConcreteTitle: string | null;
  titleMatches: ReadonlySet<TvdbEpisode>;
  minimumSeconds: number;
  tolerancePercent: number;
}): MatchedEpisodeInfo | null {
  const {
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
  } = params;

  if (sourceEpisodes.length < 2 || sourceEpisodes.length > 4) return null;
  for (let i = 1; i < sourceEpisodes.length; i++) {
    if (sourceEpisodes[i] !== sourceEpisodes[i - 1] + 1) {
      recordDecision("identity", "coordinate_conflict", "conflicting");
      return null;
    }
  }

  const resolvedInfos: Stage2EpisodeInfo[] = [];
  for (const epNum of sourceEpisodes) {
    const matches = episodeInfos.filter(
      (info) => info.episode.seasonNumber === sourceSeason && info.episode.episodeNumber === epNum
    );
    if (matches.length !== 1) {
      recordDecision("identity", "coordinate_conflict", "conflicting");
      return null;
    }
    const info = matches[0];
    if (sourceYears.some((year) => info.airedYear === null || year !== info.airedYear)) {
      recordDecision("identity", "year_conflict", "conflicting");
      return null;
    }
    resolvedInfos.push(info);
  }

  // Reject if candidate's concrete title matches an episode OUTSIDE this consecutive group,
  // or clearly contradicts every episode in the group when all carry concrete titles.
  const groupEpisodeSet = new Set(resolvedInfos.map((info) => info.episode));
  if (titleMatches.size > 0 && ![...titleMatches].some((ep) => groupEpisodeSet.has(ep))) {
    recordDecision("identity", "alias_conflict", "conflicting");
    return null;
  }
  if (
    candidateConcreteTitle &&
    resolvedInfos.every(
      (info) =>
        !info.isPlaceholder &&
        hasConcreteTitleConflict(candidateConcreteTitle, info.episode, titleMatches)
    )
  ) {
    recordDecision("identity", "alias_conflict", "conflicting");
    return null;
  }

  const runtimes = resolvedInfos.map((info) => info.ownRuntime ?? info.inferredRuntime);
  if (runtimes.some((rt) => rt === null)) {
    recordDecision("runtime", "runtime_missing", "missing");
    return null;
  }
  const combinedRuntimeSeconds = runtimes.reduce<number>((sum, rt) => sum + rt! * 60, 0);
  const durationOk = verifiedDurationCheck(
    item.duration,
    combinedRuntimeSeconds,
    minimumSeconds,
    tolerancePercent
  ).accepted;
  recordDecision(
    "runtime",
    durationOk ? "runtime_verified" : "runtime_outside_tolerance",
    durationOk ? "proven" : "conflicting"
  );
  if (!durationOk) return null;

  recordDecision("identity", "identity_verified", "proven");
  const pairedEpisodes = resolvedInfos.map((info) => info.episode);
  return {
    episode: pairedEpisodes[0],
    pairedEpisodes,
    item,
    showName: show.germanName || show.name,
    releaseShowName: show.sonarrReleaseName,
    matchedTitle: item.title,
    tvdbId: show.id,
    ...seriesMatchMeta(show),
  };
}

/**
 * Native Stage-2 daily-series matching (`seriesType === "daily"` or `seasonNumber > 1950`)
 * via explicit title airdate or `contentDates.providerDay`/`broadcastAt` (Europe/Berlin),
 * protected by concrete-title conflict checking and runtime verification.
 */
export function matchDailyEpisodeCandidate(params: {
  item: ApiResultItem;
  show: TvdbData;
  episodeInfos: readonly Stage2EpisodeInfo[];
  cleanedTitle: string;
  normalizedSeriesNames: ReadonlySet<string>;
  titleMatches: ReadonlySet<TvdbEpisode>;
  minimumSeconds: number;
  tolerancePercent: number;
}): MatchedEpisodeInfo | null {
  const {
    item,
    show,
    episodeInfos,
    cleanedTitle,
    normalizedSeriesNames,
    titleMatches,
    minimumSeconds,
    tolerancePercent,
  } = params;

  const isDailyShow =
    show.seriesType === "daily" || episodeInfos.some((info) => info.episode.seasonNumber > 1950);
  if (!isDailyShow) return null;

  const explicitTitleDate = extractGermanDateFromText(item.title);
  const targetDate = explicitTitleDate ?? resolveFallbackAirDate(item, false);
  if (!targetDate) return null;

  const targetDayKey = targetDate.toISOString().slice(0, 10);
  const dayCandidates = episodeInfos.filter((info) => info.airedDayKey === targetDayKey);
  if (dayCandidates.length !== 1) return null;

  const matchedInfo = dayCandidates[0];
  const candidateConcrete = extractConcreteCandidateTitle(
    cleanedTitle,
    normalizedSeriesNames,
    matchedInfo.episode.episodeNumber
  );
  if (hasConcreteTitleConflict(candidateConcrete, matchedInfo.episode, titleMatches)) {
    recordDecision("identity", "alias_conflict", "conflicting");
    return null;
  }

  const effectiveRuntime = matchedInfo.ownRuntime ?? matchedInfo.inferredRuntime;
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
  if (!durationOk) return null;

  recordDecision("identity", "identity_verified", "proven");
  return {
    episode: matchedInfo.episode,
    item,
    showName: show.germanName || show.name,
    releaseShowName: show.sonarrReleaseName,
    matchedTitle: item.title,
    tvdbId: show.id,
    ...seriesMatchMeta(show),
  };
}
