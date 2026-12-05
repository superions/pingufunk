import { isPlaceholderEpisodeTitle } from "@/lib/episode-title";
import { matchedEpisodeScope } from "@/lib/episode-scope";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { parseGermanDate } from "@/lib/german-date";
import { DEFAULT_LANGUAGE_POLICY, type LanguagePolicy } from "@/lib/language-policy";
import {
  mediathekProgrammeIdentitySchema,
  mediathekProgrammePairIdentitySchema,
  type MediathekProgrammeMatch,
} from "@/lib/mediathek-programme";
import { type JobSpec } from "@/lib/job-spec";
import { sourceEpoch } from "@/lib/content-dates";
import { getMinDurationSeconds, getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { isStreamingUrl } from "@/lib/stream-url";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { youtubeSourceIdentitySchema } from "@/lib/youtube-source";
import { recordDecision } from "@/server/decision-diagnostics";
import { arteVideoId } from "@/sources/arte";
import { mediaSourceIdentity } from "@/sources/enrichment-store";
import { classifyLanguageEdition, isLanguageEditionVisible } from "@/services/language-editions";
import { shouldSkipItem } from "@/services/mediathek-release";
import { parseEpisodeFromTitle } from "@/services/release-title";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/services/ruleset-identity";
import {
  ensureRulesetsLoaded,
  getAllTopics,
  getOrGenerateRulesetForShow,
  getRulesetsForTopic,
  getRulesetsForTopicAndTvdbId,
} from "@/services/rulesets";
import { getBaseShowInfoByTvdbId } from "@/services/shows";
import {
  findEpisodeByAirDate,
  findEpisodeBySeasonAndNumber,
  type ApiResultItem,
  type Filter,
  type MatchedEpisodeInfo,
  type MatchType,
  type Ruleset,
  type TitleRegexRule,
  type TitleRegexRuleType,
  type TvdbData,
  type TvdbEpisode,
  type TvSearchContext,
} from "@/types";
import {
  normalizeEpisodeTitle,
  normalizeEpisodeTitleWithNumbers,
  normalizeMatchText,
  parseMultiPartNotation,
} from "./title-normalize";

export { verifiedDurationCheck as sonarrDurationCheck } from "@/lib/verified-duration";

const compactWhitespace = (value: string) => value.normalize("NFC").trim().replace(/\s+/g, " ");

function seriesMatchMeta(show: TvdbData) {
  return {
    ...(show.seriesType ? { seriesType: show.seriesType } : {}),
    ...(show.imdbId !== undefined ? { imdbId: show.imdbId } : {}),
    ...(show.tmdbId !== undefined ? { tmdbId: show.tmdbId } : {}),
    ...(show.tvMazeId !== undefined ? { tvMazeId: show.tvMazeId } : {}),
    ...(show.tvRageId !== undefined ? { tvRageId: show.tvRageId } : {}),
  };
}

function sourceProductionYear(item: ApiResultItem): number | null {
  if (Number.isSafeInteger(item.productionYear)) return item.productionYear!;
  const labeledYear = item.description.match(
    /^(?:Fernsehfilm|Spielfilm)\s+[^\d+\r\n]{1,80}\s+((?:19|20)\d{2})(?=\s*(?:\+{3}|$))/iu
  );
  return labeledYear ? Number(labeledYear[1]) : null;
}

function eligibleRenditionUrl(value: string, hlsEnabled: boolean): string {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      (isStreamingUrl(value) ? hlsEnabled : /\.(?:mp4|m4v|mkv|webm|mov)$/i.test(url.pathname))
      ? value
      : "";
  } catch {
    return "";
  }
}

// ---------- Stage 1: Explicit Programme & YouTube Bindings ----------

/** A registered programme that changes must not fall through to ordinary coordinate matching. */
export function hasMediathekProgrammeBinding(item: ApiResultItem, show: TvdbData): boolean {
  return !!show.mediathekProgrammes?.some((binding) => binding.website === item.url_website);
}

function matchesMediathekProgramme(item: ApiResultItem, binding: MediathekProgrammeMatch): boolean {
  const parsed = parseEpisodeFromTitle(item.title);
  const edition = classifyLanguageEdition(item);
  return (
    !item.sourceRef &&
    (!item.sourceProviderId || item.sourceProviderId === "mediathekview") &&
    item.url_website === binding.website &&
    compactWhitespace(item.channel) === compactWhitespace(binding.source.channel) &&
    compactWhitespace(item.topic) === compactWhitespace(binding.topic) &&
    compactWhitespace(parsed.episodeName) === compactWhitespace(binding.source.title) &&
    parsed.season === binding.source.season &&
    parsed.episodes.length === 1 &&
    parsed.episodes[0] === binding.source.episode &&
    !edition.audioDescription &&
    !edition.signLanguage &&
    !edition.clearSpeech &&
    !edition.originalVersion &&
    edition.audioEvidence !== "other"
  );
}

function matchMediathekProgrammeEpisode(
  item: ApiResultItem,
  show: TvdbData,
  minimum: number,
  tolerance: number
): MatchedEpisodeInfo | null {
  if (show.sonarrUnavailable) return null;
  const bindings = show.mediathekProgrammes?.filter(
    (binding) => binding.website === item.url_website
  );
  if (!bindings || ![1, 2].includes(bindings.length)) return null;
  if (
    bindings.some(
      (binding) => JSON.stringify(binding.source) !== JSON.stringify(bindings[0].source)
    )
  )
    return null;
  const topics = [show.name, show.germanName, ...show.aliases.map((alias) => alias.name)];
  if (
    !topics.some(
      (topic) =>
        topic &&
        compactWhitespace(topic).toLocaleLowerCase("de-DE") ===
          compactWhitespace(item.topic).toLocaleLowerCase("de-DE")
    )
  )
    return null;
  const { target: _, ...source } = bindings[0];
  const context = { ...source, tvdbId: show.id, topic: item.topic };
  const identity =
    bindings.length === 1
      ? mediathekProgrammeIdentitySchema.safeParse({ ...context, target: bindings[0].target })
      : mediathekProgrammePairIdentitySchema.safeParse({
          ...context,
          targets: bindings
            .map((binding) => binding.target)
            .sort((a, b) => a.season - b.season || a.episode - b.episode),
        });
  if (!identity.success || !matchesMediathekProgramme(item, identity.data)) return null;
  const targets = "targets" in identity.data ? identity.data.targets : [identity.data.target];
  const episodes = targets.flatMap((target) => {
    const coordinate = `${target.season}:${target.episode}`;
    if (show.sonarrBlockedCoordinates?.includes(coordinate)) return [];
    const found = show.episodes.filter(
      (episode) =>
        episode.seasonNumber === target.season &&
        episode.episodeNumber === target.episode &&
        (episode.metadataSource === "sonarr" ||
          show.sonarrVerifiedCoordinates?.includes(coordinate))
    );
    return found.length === 1 &&
      found[0].runtime &&
      Number.isFinite(found[0].runtime) &&
      found[0].runtime > 0
      ? found
      : [];
  });
  if (episodes.length !== targets.length) return null;
  const episode = episodes[0];
  if (
    !verifiedDurationCheck(
      item.duration,
      episodes.reduce((total, part) => total + part.runtime! * 60, 0),
      minimum,
      tolerance
    ).accepted
  )
    return null;
  return {
    episode,
    item,
    showName: show.germanName || show.name,
    releaseShowName: show.sonarrReleaseName,
    matchedTitle: item.title,
    tvdbId: show.id,
    ...seriesMatchMeta(show),
    mediathekProgramme: identity.data,
    ...(episodes.length === 2
      ? { pairedEpisodes: [episodes[0], episodes[1]] as [typeof episode, typeof episode] }
      : {}),
  };
}

export function matchBoundSourceEpisode(
  item: ApiResultItem,
  show: TvdbData,
  minimum: number,
  tolerance: number
): MatchedEpisodeInfo | null {
  if (!item.sourceRef) {
    return matchMediathekProgrammeEpisode(item, show, minimum, tolerance);
  }
  const parsed = youtubeSourceIdentitySchema.strip().safeParse(item.sourceRef);
  if (!parsed.success) return null;
  const binding = parsed.data.programme;
  if (
    binding.kind !== "series" ||
    binding.targetId !== show.id ||
    show.sonarrBlockedCoordinates?.includes(`${binding.season}:${binding.episode}`)
  )
    return null;
  const episodes = show.episodes.filter(
    (episode) =>
      episode.seasonNumber === binding.season && episode.episodeNumber === binding.episode
  );
  if (episodes.length !== 1) return null;
  const episode = episodes[0];
  const accepted = verifiedDurationCheck(
    item.duration,
    episode.runtime === null ? null : episode.runtime * 60,
    minimum,
    tolerance
  ).accepted;
  if (!accepted) return null;
  return {
    episode,
    item,
    showName: show.germanName || show.name,
    releaseShowName: show.sonarrReleaseName,
    matchedTitle: item.title,
    tvdbId: show.id,
    ...seriesMatchMeta(show),
  };
}

/** Revalidate a frozen programme binding before transfer when a job carries programmeBinding. */
export async function revalidateMediathekProgramme(
  url: string,
  spec: JobSpec,
  budget = new HttpRequestBudget(4),
  signal?: AbortSignal
): Promise<ApiResultItem> {
  const binding = spec.programmeBinding;
  if (!binding) throw new Error("Invalid programme contract");
  if (binding.renditionIdentity && mediaSourceIdentity(url) !== binding.renditionIdentity) {
    throw new Error("Programme rendition changed");
  }
  signal?.throwIfAborted();
  const { queryContent } = await import("@/services/content-search");
  const rows = await queryContent(
    [
      { fields: ["topic"], query: binding.topic },
      { fields: ["title"], query: binding.source.title },
    ],
    100,
    { requestBudget: budget, signal, deferLanguageSelection: true }
  );
  signal?.throwIfAborted();
  if (!rows || rows.length >= 100) throw new Error("Programme evidence unavailable");
  const candidates = rows.filter(
    (item) =>
      matchesMediathekProgramme(item, binding) &&
      (binding.sourceDurationSeconds === undefined ||
        item.duration === binding.sourceDurationSeconds) &&
      (!binding.renditionIdentity ||
        [item.url_video, item.url_video_hd, item.url_video_low].some(
          (candidate) => candidate && mediaSourceIdentity(candidate) === binding.renditionIdentity
        ))
  );
  if (candidates.length !== 1) throw new Error("Programme source changed");
  return candidates[0];
}

export async function validateMediathekProgrammeAdmission(
  url: string,
  spec: JobSpec,
  budget = new HttpRequestBudget(32)
): Promise<void> {
  const binding = spec.programmeBinding;
  if (!binding) throw new Error("Invalid programme contract");
  const item = await revalidateMediathekProgramme(url, spec, budget);
  const { openSonarrSession, mergeSonarrShow } = await import("@/services/sonarr-provider");
  const session = await openSonarrSession();
  const fresh = session ? await session.show(binding.tvdbId, budget, true) : null;
  if (!fresh) throw new Error("Programme target unavailable");
  const show = mergeSonarrShow(await getBaseShowInfoByTvdbId(binding.tvdbId, budget), fresh);
  if (!show) throw new Error("Programme target unavailable");
  const tolerance = Number(
    configuredSetting(
      "matching.sonarr.tolerancePercent",
      await getSetting("matching.sonarr.tolerancePercent")
    )
  );
  if (binding.tolerancePercent !== undefined && binding.tolerancePercent !== tolerance) {
    throw new Error("Programme policy changed");
  }
  const match = matchMediathekProgrammeEpisode(item, show, 0, tolerance);
  if (!match?.mediathekProgramme) throw new Error("Programme binding changed");
  const metadataSeconds = match.pairedEpisodes
    ? match.pairedEpisodes.reduce((sum, part) => sum + part.runtime! * 60, 0)
    : match.episode.runtime! * 60;
  if (
    binding.metadataDurationSeconds !== undefined &&
    binding.metadataDurationSeconds !== metadataSeconds
  ) {
    throw new Error("Programme binding changed");
  }
  budget.assertAvailable();
}

// ---------- Stage 2: Canonical Episode Match (incl. generalized (1/6) multi-part) ----------

/**
 * Single-pass canonical episode matching against src/metadata/ (ArrInventory + TVDB + shows.json).
 * - Precedence: Stage 1 explicit programme/YouTube binding -> Stage 2 canonical episode match
 * - Generalized (1/6) / `Teil 1 von 6` multi-part matching for single-season series across ALL broadcasters
 * - No hidden title-word blacklists (`trailer|teaser|preview|clip|outtakes` removed; duration & Arr govern)
 */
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

function getFieldValue(item: ApiResultItem, fieldName: string): string {
  switch (fieldName) {
    case "channel":
      return item.channel;
    case "topic":
      return item.topic;
    case "title":
      return item.title;
    case "description":
      return item.description;
    case "timestamp":
      return item.filmlisteTimestamp.toString();
    case "duration":
      return item.duration.toString();
    case "size":
      return item.size.toString();
    case "url_website":
      return item.url_website;
    case "url_video":
      return item.url_video;
    case "url_video_low":
      return item.url_video_low;
    case "url_video_hd":
      return item.url_video_hd;
    default:
      return "";
  }
}

function filterMatches(item: ApiResultItem, filter: Filter): boolean {
  const attributeValue = getFieldValue(item, filter.attribute);
  const filterValue = String(filter.value);
  switch (filter.type) {
    case "ExactMatch" as MatchType:
      return attributeValue.toLowerCase() === filterValue.toLowerCase();
    case "Contains" as MatchType:
      return attributeValue.toLowerCase().includes(filterValue.toLowerCase());
    case "Regex" as MatchType:
      try {
        return new RegExp(filterValue).test(attributeValue);
      } catch {
        return false;
      }
    case "GreaterThan" as MatchType: {
      const attrNum = parseFloat(attributeValue);
      const filterNum = parseFloat(filterValue);
      return !isNaN(attrNum) && !isNaN(filterNum) && attrNum > filterNum * 60;
    }
    case "LessThan" as MatchType: {
      const attrNum = parseFloat(attributeValue);
      const filterNum = parseFloat(filterValue);
      return !isNaN(attrNum) && !isNaN(filterNum) && attrNum < filterNum * 60;
    }
    default:
      return false;
  }
}

function extractValueUsingRegex(item: ApiResultItem, pattern: string | null): string | null {
  if (!pattern) return null;
  const fieldValue = getFieldValue(item, "title");
  if (!fieldValue) return null;
  try {
    const match = fieldValue.match(pattern);
    return match && match.length > 1 ? match[1] : null;
  } catch {
    return null;
  }
}

function buildTitleFromRegexRules(item: ApiResultItem, rulesJson: string): string | null {
  let rules: TitleRegexRule[];
  try {
    rules = JSON.parse(rulesJson);
  } catch {
    return null;
  }
  const parts: string[] = [];
  for (const rule of rules) {
    if (rule.type === ("static" as TitleRegexRuleType)) {
      if (rule.value) parts.push(rule.value);
    } else if (rule.type === ("regex" as TitleRegexRuleType)) {
      if (!rule.field || !rule.pattern) continue;
      const fieldValue = getFieldValue(item, rule.field);
      if (!fieldValue) continue;
      try {
        const match = fieldValue.match(rule.pattern);
        if (match) parts.push(match.length > 1 ? match[1] : match[0]);
      } catch {
        /* Invalid regex rule is ignored safely. */
      }
    }
  }
  return parts.length > 0 ? parts.join("") : null;
}

function normalizeForComparison(str: string): string {
  return str
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshteinDistance(a: string, b: string): number {
  const matrix: number[][] = [];
  for (let i = 0; i <= b.length; i++) matrix[i] = [i];
  for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= b.length; i++) {
    for (let j = 1; j <= a.length; j++) {
      matrix[i][j] =
        b.charAt(i - 1) === a.charAt(j - 1)
          ? matrix[i - 1][j - 1]
          : Math.min(matrix[i - 1][j - 1] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j] + 1);
    }
  }
  return matrix[b.length][a.length];
}

function calculateSimilarity(str1: string, str2: string): number {
  const s1 = normalizeForComparison(str1);
  const s2 = normalizeForComparison(str2);
  if (s1 === s2) return 1.0;
  if (!s1 || !s2) return 0.0;
  const maxLen = Math.max(s1.length, s2.length);
  return (maxLen - levenshteinDistance(s1, s2)) / maxLen;
}

function matchEpisodeByTitle(
  extractedTitle: string,
  episodes: TvdbEpisode[],
  strategy: "fuzzy" | "strict",
  threshold: number
): TvdbEpisode | null {
  const normalizedExtracted = normalizeForComparison(extractedTitle);
  if (!normalizedExtracted) return null;
  if (strategy === "strict") {
    return episodes.find((ep) => normalizeForComparison(ep.name) === normalizedExtracted) ?? null;
  }
  let bestMatch: TvdbEpisode | null = null;
  let bestScore = 0;
  let tied = false;
  for (const ep of episodes) {
    const score = calculateSimilarity(extractedTitle, ep.name);
    if (score >= threshold) {
      if (score > bestScore) {
        bestScore = score;
        bestMatch = ep;
        tied = false;
      } else if (score === bestScore) {
        tied = true;
      }
    }
  }
  return tied ? null : bestMatch;
}

function matchItemAgainstRuleset(
  item: ApiResultItem,
  ruleset: Ruleset,
  tvdbData: TvdbData,
  strategy: "fuzzy" | "strict",
  threshold: number
): TvdbEpisode | null {
  let filters: Filter[] = [];
  try {
    const parsed = JSON.parse(ruleset.filters);
    if (Array.isArray(parsed)) filters = parsed as Filter[];
  } catch {
    return null;
  }
  if (!filters.every((filter) => filterMatches(item, filter))) return null;
  if (isSharedSeriesTopic(item.topic) && !hasSharedTopicSeriesEvidence(item, tvdbData)) return null;

  switch (ruleset.matchingStrategy) {
    case "SeasonAndEpisodeNumber": {
      const seasonStr = extractValueUsingRegex(item, ruleset.seasonRegex);
      const episodeStr = extractValueUsingRegex(item, ruleset.episodeRegex);
      if (seasonStr && episodeStr) {
        const s = parseInt(seasonStr, 10);
        const e = parseInt(episodeStr, 10);
        if (!isNaN(s) && !isNaN(e)) {
          return findEpisodeBySeasonAndNumber(tvdbData, s, e) ?? null;
        }
      }
      return null;
    }
    case "ItemTitleExact":
    case "ItemTitleIncludes":
    case "ItemTitleEqualsAirdate": {
      const extracted = buildTitleFromRegexRules(item, ruleset.titleRegexRules) || item.title;
      if (ruleset.matchingStrategy === "ItemTitleEqualsAirdate") {
        const parsed = parseGermanDate(extracted);
        if (parsed) return findEpisodeByAirDate(tvdbData, parsed) ?? null;
        const epoch = sourceEpoch(item);
        return epoch !== null && epoch !== undefined
          ? (findEpisodeByAirDate(tvdbData, new Date(epoch * 1000)) ?? null)
          : null;
      }
      return matchEpisodeByTitle(extracted, tvdbData.episodes, strategy, threshold);
    }
    default: {
      const seasonStr = extractValueUsingRegex(item, ruleset.seasonRegex);
      const episodeStr = extractValueUsingRegex(item, ruleset.episodeRegex);
      if (seasonStr && episodeStr) {
        const s = parseInt(seasonStr, 10);
        const e = parseInt(episodeStr, 10);
        if (!isNaN(s) && !isNaN(e)) {
          const found = findEpisodeBySeasonAndNumber(tvdbData, s, e);
          if (found) return found;
        }
      }
      const extracted = buildTitleFromRegexRules(item, ruleset.titleRegexRules) || item.title;
      const byTitle = matchEpisodeByTitle(extracted, tvdbData.episodes, strategy, threshold);
      if (byTitle) return byTitle;
      const epoch = sourceEpoch(item);
      return epoch !== null && epoch !== undefined
        ? (findEpisodeByAirDate(tvdbData, new Date(epoch * 1000)) ?? null)
        : null;
    }
  }
}

/**
 * Linear 3-stage series classifier:
 *   Stage 1: Explicit Programme / YouTube Binding
 *   Stage 2: Canonical Episode Match against src/metadata/
 *   Stage 3: Rulesets (only for candidates not claimed by Stage 1 or 2)
 * Unclaimed items remain available for Stage 4 neutral raw candidate handling.
 */
export async function applyRulesetFilters(
  items: ApiResultItem[],
  tvdbData?: TvdbData,
  hlsEnabled = true,
  filterTvdbId: number | null = null,
  budget?: HttpRequestBudget
): Promise<{ matchedEpisodes: MatchedEpisodeInfo[]; unmatchedItems: ApiResultItem[] }> {
  await ensureRulesetsLoaded(budget);
  const minDuration = await getMinDurationSeconds();
  const strategy = configuredSetting("matching.strategy", await getSetting("matching.strategy")) as
    "fuzzy" | "strict";
  const threshold = Number(
    configuredSetting("matching.threshold", await getSetting("matching.threshold"))
  );
  const tolerance = Number(
    configuredSetting(
      "matching.sonarr.tolerancePercent",
      await getSetting("matching.sonarr.tolerancePercent")
    )
  );

  const matchedEpisodes: MatchedEpisodeInfo[] = [];
  const claimedItems = new Set<ApiResultItem>();
  const tvdbCache = new Map<number, TvdbData | null>();
  if (tvdbData) tvdbCache.set(tvdbData.id, tvdbData);

  // Stage 1 & Stage 2 when target show metadata is provided directly
  if (tvdbData) {
    const boundAndCanonical = matchSonarrEpisodes(
      tvdbData,
      items,
      minDuration,
      tolerance,
      DEFAULT_LANGUAGE_POLICY,
      hlsEnabled,
      true
    );
    for (const match of boundAndCanonical) {
      matchedEpisodes.push(match);
      claimedItems.add(match.item);
    }
    // Registered programme bindings that failed verification must NOT leak into rulesets!
    for (const item of items) {
      if (hasMediathekProgrammeBinding(item, tvdbData)) claimedItems.add(item);
    }
  }

  // Stage 3: Rulesets for remaining unclaimed items
  const availableTopics = new Set(getAllTopics().map((t) => t.toLowerCase()));
  const unmatchedItems: ApiResultItem[] = [];

  for (const item of items) {
    if (claimedItems.has(item)) continue;
    if (shouldSkipItem(item, minDuration, hlsEnabled)) continue;

    if (item.sourceRef) {
      const targetId =
        item.sourceRef.programme.kind === "series" ? item.sourceRef.programme.targetId : null;
      if (targetId && (filterTvdbId === null || targetId === filterTvdbId)) {
        let show = tvdbCache.get(targetId);
        if (show === undefined) {
          show = await getBaseShowInfoByTvdbId(targetId, budget);
          tvdbCache.set(targetId, show);
        }
        if (show) {
          const bound = matchBoundSourceEpisode(item, show, minDuration, tolerance);
          if (bound) {
            matchedEpisodes.push(bound);
            claimedItems.add(item);
            continue;
          }
        }
      }
      unmatchedItems.push(item);
      continue;
    }

    let rulesets: Ruleset[] = [];
    if (filterTvdbId !== null) {
      rulesets = getRulesetsForTopicAndTvdbId(item.topic, filterTvdbId);
      if (rulesets.length === 0 && tvdbData && availableTopics.size >= 0) {
        const generated = await getOrGenerateRulesetForShow(tvdbData.id, tvdbData, budget);
        if (generated && generated.topic.toLowerCase() === item.topic.toLowerCase()) {
          rulesets = [generated];
        }
      }
    } else if (availableTopics.has(item.topic.toLowerCase())) {
      rulesets = getRulesetsForTopic(item.topic);
    }

    let matchedByRule = false;
    for (const ruleset of rulesets) {
      let show = tvdbCache.get(ruleset.mediaId);
      if (show === undefined) {
        show = await getBaseShowInfoByTvdbId(ruleset.mediaId, budget);
        tvdbCache.set(ruleset.mediaId, show);
      }
      if (!show) continue;
      if (hasMediathekProgrammeBinding(item, show)) {
        const bound = matchBoundSourceEpisode(item, show, minDuration, tolerance);
        if (bound) {
          matchedEpisodes.push(bound);
          matchedByRule = true;
        }
        break;
      }
      const episode = matchItemAgainstRuleset(item, ruleset, show, strategy, threshold);
      if (episode) {
        const coord = `${episode.seasonNumber}:${episode.episodeNumber}`;
        if (show.sonarrBlockedCoordinates?.includes(coord)) continue;
        matchedEpisodes.push({
          episode,
          item,
          showName: show.germanName || show.name,
          releaseShowName: show.sonarrReleaseName,
          matchedTitle: item.title,
          tvdbId: show.id,
          ...seriesMatchMeta(show),
        });
        matchedByRule = true;
        break;
      }
    }

    if (!matchedByRule) {
      unmatchedItems.push(item);
    }
  }

  return { matchedEpisodes, unmatchedItems };
}

// ---------- Stage 4: Neutral Raw Candidates & Search Context Helpers ----------

export function tvSearchContextKey(context: TvSearchContext): string {
  return JSON.stringify([context.query, context.tvdbId, context.season, context.episode]);
}

export function hasEpisodeCoordinates(context: TvSearchContext): boolean {
  return !!context.season || !!context.episode;
}

export function parseNumericCoordinate(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function getDailyDateKey(context: TvSearchContext): string | null | undefined {
  if (!context.episode?.includes("/")) return undefined;
  if (!context.season || !/^\d{4}$/.test(context.season)) return null;
  const match = context.episode.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (!match) return null;
  const year = Number(context.season);
  const month = Number(match[1]);
  const day = Number(match[2]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return null;
  return `${context.season}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function getAiredDateKey(aired: Date | null): string | null {
  if (!aired) return null;
  const date = new Date(aired);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function matchesTvdbEpisode(episode: TvdbEpisode, context: TvSearchContext): boolean {
  const dailyDate = getDailyDateKey(context);
  if (dailyDate !== undefined) {
    return dailyDate !== null && getAiredDateKey(episode.aired) === dailyDate;
  }
  const seasonText = context.season?.trim() || null;
  const episodeText = context.episode?.trim() || null;
  const season = parseNumericCoordinate(seasonText);
  const episodeNumber = parseNumericCoordinate(episodeText);
  if (seasonText && season === null) return false;
  if (episodeText && episodeNumber === null) return false;
  if (season !== null) {
    const isAiredYear =
      episodeText === null &&
      /^\d{4}$/.test(seasonText ?? "") &&
      season >= 1900 &&
      season <= 2100 &&
      getAiredDateKey(episode.aired)?.startsWith(`${season}-`);
    if (episode.seasonNumber !== season && !isAiredYear) return false;
  }
  return episodeNumber === null || episode.episodeNumber === episodeNumber;
}

function matchesSourceCoordinates(item: ApiResultItem, context: TvSearchContext): boolean {
  const dailyDate = getDailyDateKey(context);
  if (dailyDate !== undefined) return false;
  const seasonText = context.season?.trim() || null;
  const episodeText = context.episode?.trim() || null;
  const season = parseNumericCoordinate(seasonText);
  const episodeNumber = parseNumericCoordinate(episodeText);
  if (seasonText && season === null) return false;
  if (episodeText && episodeNumber === null) return false;
  const parsed = parseEpisodeFromTitle(item.title);
  if (season !== null && parsed.season !== season) return false;
  if (episodeNumber !== null && !parsed.episodes.includes(episodeNumber)) return false;
  return true;
}

export function matchesGenericSearchContext(
  item: ApiResultItem,
  context: TvSearchContext
): boolean {
  if (context.tvdbId !== null) return false;
  return !hasEpisodeCoordinates(context) || matchesSourceCoordinates(item, context);
}

/** Missing source coordinates permit a neutral candidate, never request-coordinate adoption. */
export function matchesUnknownTvCandidate(
  item: ApiResultItem,
  context: TvSearchContext,
  show?: TvdbData
): boolean {
  if (getDailyDateKey(context) !== undefined) return false;
  const parsed = parseEpisodeFromTitle(item.title);
  if (parsed.episodes.length > 0) return false;
  const names = show
    ? [show.name, show.germanName, ...show.aliases.map((alias) => alias.name)]
    : [context.query];
  const norm = (value: string) =>
    value.normalize("NFKC").toLocaleLowerCase("de-DE").replace(/\s+/g, " ").trim();
  return names
    .filter((name): name is string => !!name)
    .some((name) => {
      const goal = norm(name);
      const title = norm(item.title);
      return (
        goal.length >= 3 &&
        ((!isSharedSeriesTopic(item.topic) && norm(item.topic) === goal) ||
          title === goal ||
          (title.startsWith(goal) && /^[\s:(\-–]/.test(title.slice(goal.length))))
      );
    });
}

export function getDesiredEpisodes(
  tvdbData: TvdbData,
  context: TvSearchContext
): TvdbEpisode[] | null {
  if (!hasEpisodeCoordinates(context)) return null;
  return tvdbData.episodes.filter((episode) => matchesTvdbEpisode(episode, context));
}

export function applyDesiredEpisodeFilter(
  matched: MatchedEpisodeInfo[],
  tvdbData: TvdbData | null,
  context: TvSearchContext
): MatchedEpisodeInfo[] {
  if (!hasEpisodeCoordinates(context)) return matched;
  if (!tvdbData) {
    return matched.filter((entry) =>
      matchedEpisodeScope(entry).some((ep) => matchesTvdbEpisode(ep, context))
    );
  }
  const desired = getDesiredEpisodes(tvdbData, context);
  if (desired === null) return matched;
  const desiredSet = new Set(desired.map((ep) => `${ep.seasonNumber}:${ep.episodeNumber}`));
  return matched.filter((entry) =>
    matchedEpisodeScope(entry).some((ep) =>
      desiredSet.has(`${ep.seasonNumber}:${ep.episodeNumber}`)
    )
  );
}
