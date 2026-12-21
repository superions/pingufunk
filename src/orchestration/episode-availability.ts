import { normalizeCatalogueText } from "@/catalogue/types";
import { parseEpisodeFromTitle } from "@/matching/release-title";
import type { ApiResultItem } from "@/types";
import type { SourceAvailabilityBadge } from "./availability";

export const MAX_WANTED_EPISODES_PER_SERIES = 50;

export interface WantedEpisodeInput {
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  airDate: string | null;
}

export interface WantedEpisodeAvailability {
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  airDate: string | null;
  status: "available" | "ad_or_ov_only" | "not_found";
  earliestAvailableUntil: string | null;
  sources: SourceAvailabilityBadge[];
  matchExplainHref: string;
}

export type EpisodeBadgeBuilder = (items: ApiResultItem[]) => {
  status: "available" | "ad_or_ov_only" | "not_found";
  badges: SourceAvailabilityBadge[];
  earliestAvailableUntil: string | null;
};

/** Build a deep link into `/logs` Match-Debugger for a series, episode, or movie. */
export function buildMatchExplainHref(
  target:
    | { kind: "series"; tvdbId: number; season?: number; episode?: number }
    | { kind: "movie"; tmdbId: number }
): string {
  const params = new URLSearchParams({ tab: "match", kind: target.kind });
  if (target.kind === "series") {
    params.set("tvdbId", String(target.tvdbId));
    if (typeof target.season === "number") params.set("season", String(target.season));
    if (typeof target.episode === "number") params.set("episode", String(target.episode));
  } else {
    params.set("tmdbId", String(target.tmdbId));
  }
  return `/logs?${params.toString()}`;
}

function isoDateFromEpochSeconds(epochSec: number | undefined): string | null {
  if (typeof epochSec !== "number" || !Number.isFinite(epochSec) || epochSec <= 0) return null;
  const d = new Date(epochSec * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : null;
}

function titleContainsAirDate(title: string, airDate: string): boolean {
  if (title.includes(airDate)) return true;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(airDate);
  if (!match) return false;
  const [, yyyy, mm, dd] = match;
  return title.includes(`${dd}.${mm}.${yyyy}`);
}

function isPlaceholderTitle(normalizedTitle: string): boolean {
  return /^(?:folge|episode|teil|part)\s*\d+$/.test(normalizedTitle);
}

interface ParsedCandidate {
  item: ApiResultItem;
  parsed: ReturnType<typeof parseEpisodeFromTitle>;
  normalizedTitle: string;
  normalizedEpisodeName: string;
  candidateDate: string | null;
}

function matchesEpisode(
  ep: WantedEpisodeInput,
  tvdbId: number,
  candidate: ParsedCandidate
): boolean {
  const { item, parsed, normalizedTitle, normalizedEpisodeName, candidateDate } = candidate;

  // 1. Exact YouTube programme coordinates take authoritative precedence.
  if (item.sourceRef?.programme.kind === "series") {
    if (item.sourceRef.programme.targetId !== tvdbId) return false;
    return (
      item.sourceRef.programme.season === ep.seasonNumber &&
      item.sourceRef.programme.episode === ep.episodeNumber
    );
  }

  // 2. Explicit SxxEyy / Staffel X Folge Y coordinates parsed from catalogue title.
  if (parsed.season !== null && parsed.episodes.length > 0) {
    return parsed.season === ep.seasonNumber && parsed.episodes.includes(ep.episodeNumber);
  }

  // 3. Episode-only coordinate (e.g. "Folge 1"): match season 1 or matching episode title.
  const normEpTitle = normalizeCatalogueText(ep.title);
  if (parsed.season === null && parsed.episodes.length > 0) {
    if (ep.seasonNumber === 1 && parsed.episodes.includes(ep.episodeNumber)) {
      return true;
    }
    if (
      normEpTitle.length >= 5 &&
      !isPlaceholderTitle(normEpTitle) &&
      normalizedEpisodeName.includes(normEpTitle)
    ) {
      return true;
    }
    return false;
  }

  // 4. Airdate match for dated/daily shows.
  if (ep.airDate) {
    if (
      item.contentDates?.providerDay === ep.airDate ||
      candidateDate === ep.airDate ||
      titleContainsAirDate(item.title, ep.airDate)
    ) {
      return true;
    }
  }

  // 5. Non-placeholder episode title substring fallback when no conflicting S/E exists.
  if (
    normEpTitle.length >= 5 &&
    !isPlaceholderTitle(normEpTitle) &&
    normalizedTitle.includes(normEpTitle)
  ) {
    return true;
  }

  return false;
}

/**
 * Derive per-episode availability strictly in-memory against already-loaded series candidates
 * (0 additional DB queries or external API calls), preserving ascending season/episode order
 * and retaining the newest 50 missing episodes when a long-running series exceeds the cap.
 */
export function computeSeriesEpisodeAvailability(
  tvdbId: number,
  episodes: WantedEpisodeInput[],
  candidates: ApiResultItem[],
  buildBadges: EpisodeBadgeBuilder
): WantedEpisodeAvailability[] {
  const sortedEpisodes = [...episodes]
    .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber)
    .slice(-MAX_WANTED_EPISODES_PER_SERIES);

  const parsedCandidates: ParsedCandidate[] = candidates.map((item) => {
    const parsed = parseEpisodeFromTitle(item.title);
    const candidateDate =
      item.contentDates?.providerDay ??
      isoDateFromEpochSeconds(item.contentDates?.broadcastAt) ??
      isoDateFromEpochSeconds(item.filmlisteTimestamp);
    return {
      item,
      parsed,
      normalizedTitle: normalizeCatalogueText(item.title),
      normalizedEpisodeName: normalizeCatalogueText(parsed.episodeName),
      candidateDate,
    };
  });

  return sortedEpisodes.map((ep) => {
    const matchedItems = parsedCandidates
      .filter((candidate) => matchesEpisode(ep, tvdbId, candidate))
      .map((candidate) => candidate.item);
    const { status, badges, earliestAvailableUntil } = buildBadges(matchedItems);
    return {
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      title: ep.title,
      airDate: ep.airDate,
      status,
      earliestAvailableUntil,
      sources: badges,
      matchExplainHref: buildMatchExplainHref({
        kind: "series",
        tvdbId,
        season: ep.seasonNumber,
        episode: ep.episodeNumber,
      }),
    };
  });
}
