import { HttpRequestBudget } from "@/lib/fetch-retry";
import {
  mediathekProgrammeIdentitySchema,
  mediathekProgrammePairIdentitySchema,
  type MediathekProgrammeMatch,
} from "@/lib/mediathek-programme";
import type { JobSpec } from "@/lib/job-spec";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { isStreamingUrl } from "@/lib/stream-url";
import { verifiedDurationCheck } from "@/lib/verified-duration";
import { youtubeSourceIdentitySchema } from "@/lib/youtube-source";
import { classifyLanguageEdition } from "@/lib/language-editions";
import { hasSharedTopicSeriesEvidence, isSharedSeriesTopic } from "@/lib/ruleset-identity";
import { parseEpisodeFromTitle } from "@/matching/release-title";
import { arteVideoId } from "@/sources/registry";
import { mediaSourceIdentity } from "@/sources/enrichment-store";
import { getBaseSeriesMetadata } from "@/metadata";
import { type ApiResultItem, type MatchedEpisodeInfo, type TvdbData } from "@/types";
import type { ContentSearchFn } from "@/types/provider";
import { normalizeMatchText } from "./title-normalize";

const compactWhitespace = (value: string) => value.normalize("NFC").trim().replace(/\s+/g, " ");

/**
 * Single authoritative topic-ownership gate for series candidates: exact match against
 * show/alias/verified-rule topics, or a shared Mediathek topic backed by verified ARTE
 * adapter video ID and title-prefix evidence.
 */
export function hasSeriesTopicOwnership(
  candidate: ApiResultItem,
  show: TvdbData,
  ruleTopics: readonly string[] = [],
  precomputedNames?: ReadonlySet<string>
): boolean {
  const nameSet =
    precomputedNames ??
    new Set(
      [show.name, show.germanName, ...show.aliases.map((alias) => alias.name), ...ruleTopics]
        .filter((name): name is string => !!name)
        .map(normalizeMatchText)
    );
  if (nameSet.has(normalizeMatchText(candidate.topic))) return true;
  return Boolean(
    isSharedSeriesTopic(candidate.topic) &&
    candidate.verifiedProviderItemId?.sourceModule === "arte" &&
    candidate.verifiedProviderItemId.id === arteVideoId(candidate.url_website) &&
    hasSharedTopicSeriesEvidence(candidate, show)
  );
}

export function seriesMatchMeta(show: TvdbData) {
  return {
    ...(show.seriesType ? { seriesType: show.seriesType } : {}),
    ...(show.imdbId !== undefined ? { imdbId: show.imdbId } : {}),
    ...(show.tmdbId !== undefined ? { tmdbId: show.tmdbId } : {}),
    ...(show.tvMazeId !== undefined ? { tvMazeId: show.tvMazeId } : {}),
    ...(show.tvRageId !== undefined ? { tvRageId: show.tvRageId } : {}),
  };
}

export function sourceProductionYear(item: ApiResultItem): number | null {
  if (Number.isSafeInteger(item.productionYear)) return item.productionYear!;
  const labeledYear = item.description.match(
    /^(?:Fernsehfilm|Spielfilm)\s+[^\d+\r\n]{1,80}\s+((?:19|20)\d{2})(?=\s*(?:\+{3}|$))/iu
  );
  return labeledYear ? Number(labeledYear[1]) : null;
}

export function eligibleRenditionUrl(value: string, hlsEnabled: boolean): string {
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
  searchContent: ContentSearchFn,
  budget = new HttpRequestBudget(4),
  signal?: AbortSignal
): Promise<ApiResultItem> {
  const binding = spec.programmeBinding;
  if (!binding) throw new Error("Invalid programme contract");
  if (binding.renditionIdentity && mediaSourceIdentity(url) !== binding.renditionIdentity) {
    throw new Error("Programme rendition changed");
  }
  signal?.throwIfAborted();
  const rows = await searchContent(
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
  searchContent: ContentSearchFn,
  budget = new HttpRequestBudget(32)
): Promise<void> {
  const binding = spec.programmeBinding;
  if (!binding) throw new Error("Invalid programme contract");
  const item = await revalidateMediathekProgramme(url, spec, searchContent, budget);
  const { openSonarrSession, mergeSonarrShow } = await import("@/inventory/sonarr-provider");
  const session = await openSonarrSession();
  const fresh = session ? await session.show(binding.tvdbId, budget, true) : null;
  if (!fresh) throw new Error("Programme target unavailable");
  const show = mergeSonarrShow(await getBaseSeriesMetadata(binding.tvdbId, budget), fresh);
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
