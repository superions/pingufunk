import { verifiedDurationCheck } from "@/lib/verified-duration";
import { normalizeCatalogueText } from "@/catalogue/types";
import { parseEpisodeFromTitle } from "@/matching/release-title";
import { normalizePositiveRuntime } from "@/matching/series-episode-match";
import { hasSeriesTopicOwnership } from "@/matching/series-programme";
import type { ApiResultItem, TvdbData } from "@/types";

export type MatchBlockReason = "topic_mismatch" | "runtime_mismatch" | "runtime_missing";

export interface WantedEpisodeInput {
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  airDate: string | null;
  runtimeMinutes?: number | null;
  cutoffUnmet?: boolean;
  currentQuality?: string | null;
}

export interface ParsedAvailabilityCandidate {
  item: ApiResultItem;
  parsed: ReturnType<typeof parseEpisodeFromTitle>;
  normalizedTitle: string;
  normalizedEpisodeName: string;
  candidateDate: string | null;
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

export function parseAvailabilityCandidates(
  candidates: readonly ApiResultItem[]
): ParsedAvailabilityCandidate[] {
  return candidates.map((item) => {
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
}

function isConcreteTitleMatch(
  ep: WantedEpisodeInput,
  candidate: ParsedAvailabilityCandidate
): boolean {
  const normEpTitle = normalizeCatalogueText(ep.title);
  if (normEpTitle.length < 5 || isPlaceholderTitle(normEpTitle)) return false;
  return (
    candidate.normalizedTitle.includes(normEpTitle) ||
    candidate.normalizedEpisodeName.includes(normEpTitle)
  );
}

export function matchesAvailabilityEpisode(
  ep: WantedEpisodeInput,
  tvdbId: number,
  candidate: ParsedAvailabilityCandidate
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

export function evaluateCandidateForEpisode(
  ep: WantedEpisodeInput,
  tvdbId: number,
  candidate: ParsedAvailabilityCandidate,
  stubShow: TvdbData,
  ruleTopics: readonly string[],
  seasonRuntimes: ReadonlyMap<number, number>,
  minDuration: number,
  tolerance: number
): { ok: true } | { ok: false; reason: MatchBlockReason } {
  const { item } = candidate;
  const isBoundYoutube =
    item.sourceRef?.programme.kind === "series" && item.sourceRef.programme.targetId === tvdbId;

  // Topic ownership gate mirrors matchSonarrEpisodes (exact/alias/rule topic or verified ARTE shared topic).
  if (!isBoundYoutube && !hasSeriesTopicOwnership(item, stubShow, ruleTopics)) {
    return { ok: false, reason: "topic_mismatch" };
  }

  const ownRuntime = normalizePositiveRuntime(ep.runtimeMinutes);
  const inferredRuntime =
    ownRuntime === null && ep.seasonNumber > 0
      ? (seasonRuntimes.get(ep.seasonNumber) ?? null)
      : null;
  const concreteTitle = isConcreteTitleMatch(ep, candidate);

  if (ownRuntime !== null) {
    if (!verifiedDurationCheck(item.duration, ownRuntime * 60, minDuration, tolerance).accepted) {
      return { ok: false, reason: "runtime_mismatch" };
    }
    return { ok: true };
  }

  if (inferredRuntime !== null) {
    if (item.duration < minDuration) {
      return { ok: false, reason: "runtime_mismatch" };
    }
    if (
      !concreteTitle &&
      !isBoundYoutube &&
      !verifiedDurationCheck(item.duration, inferredRuntime * 60, minDuration, tolerance).accepted
    ) {
      return { ok: false, reason: "runtime_mismatch" };
    }
    return { ok: true };
  }

  if (!isBoundYoutube && !concreteTitle) {
    return { ok: false, reason: "runtime_missing" };
  }
  if (item.duration < minDuration) {
    return { ok: false, reason: "runtime_mismatch" };
  }
  return { ok: true };
}

export function pickPrimaryBlockReason(reasons: readonly MatchBlockReason[]): MatchBlockReason {
  if (reasons.includes("runtime_mismatch")) return "runtime_mismatch";
  if (reasons.includes("runtime_missing")) return "runtime_missing";
  return "topic_mismatch";
}
