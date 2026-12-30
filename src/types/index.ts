import type {
  ContentDates,
  MediathekProgrammeBinding,
  MediathekProgrammeMatch,
  RenditionSelector,
  SourceAudioEvidence,
  SourceAudioTrack,
  SourceAvailability,
  SourceMediaCodecs,
  SourceSubtitleTrack,
  YoutubeSourceIdentity,
  YoutubeSourceReference,
} from "./source-media";
// Mediathek API Types
/** Server-authored NZBs selected by rendition; clients treat the payload as opaque. */
export type UiNzbDownloads = Partial<Record<RenditionSelector, string>>;

/** Bounded retrieval coverage, not a total count of a provider's catalogue. */
export interface UiSearchCoverage {
  complete: boolean;
  baseComplete?: boolean;
  candidateWindowLimited: boolean;
  resultLimitReached: boolean;
  eligibleCount: number;
  returnedCount: number;
  sources: Array<{
    providerId: "mediathekview" | "orf" | "srf" | "youtube";
    state: "complete" | "failed" | "disabled";
    candidateCount: number;
  }>;
}

export interface MediathekApiResponse {
  result: MediathekApiResult;
  err: unknown | null;
}

interface MediathekApiResult {
  results: ApiResultItem[];
  queryInfo: QueryInfo;
}

interface QueryInfo {
  filmlisteTimestamp: number;
  searchEngineTime: number;
  resultCount: number;
  totalResults: number;
}

export interface ApiResultItem {
  id?: string;
  channel: string;
  topic: string;
  title: string;
  description: string;
  /** Shipped catalogue-update timestamp; preserved for IDs/pubDate, never an aired date or film year. */
  filmlisteTimestamp: number;
  /** Transient validated adapter facts; never accepted wholesale from a catalogue response. */
  contentDates?: ContentDates;
  sourceAvailability?: SourceAvailability;
  duration: number;
  size: number;
  url_website: string;
  /** Optional provider subtitle URL; not audio-language evidence or a download instruction. */
  url_subtitle?: string;
  /** Optional MediathekView Filmliste geographic availability code (`DE`, `AT`, `CH`, `DE-AT-CH`, `EU`). */
  geo?: string;
  /** Explicit production-year metadata only, never derived from catalogue timestamps. */
  productionYear?: number;
  url_video: string;
  url_video_low: string;
  url_video_hd: string;
  /** Set only by an adapter with a verified provider audio-language contract. */
  audioLanguage?: string | null;
  subtitleLanguage?: string | null;
  subtitleLanguages?: string[];
  sourceSubtitleTracks?: SourceSubtitleTrack[];
  sourceAudioTracks?: SourceAudioTrack[];
  bandwidthBps?: number;
  originalVersion?: boolean;
  audioDescription?: boolean;
  signLanguage?: boolean;
  clearSpeech?: boolean;
  /** Transient adapter proof, never accepted from raw MediathekView fields. */
  verifiedProviderItemId?: { sourceModule: string; id: string };
  /** Server-only exact-rendition proof; untrusted catalogue fields never supply this. */
  sourceAudioEvidence?: SourceAudioEvidence;
  /** Bounded MP4 metadata windows/version, never accepted from raw catalogue fields. */
  sourceAssetFingerprint?: string;
  /** Preserve shipped rendition identity when better evidence adds release labels. */
  releaseVariantKey?: string;
  /** Server-authored dimensions bound to the exact rendition, never catalogue slot names. */
  sourceVideoDimensions?: Array<{ url: string; width: number; height: number }>;
  /** Optional codec/channel hints proven by source adapters or MP4/HLS inspection. */
  sourceMediaCodecs?: SourceMediaCodecs;
  /** Internal source owner only, never accepted from raw catalogue properties. */
  sourceProviderId?: "mediathekview" | "orf" | "srf" | "youtube";
  /** Internal stale Filmliste slot URL rewritten to a canonical live URL during enrichment. */
  resolvedFromUrl?: string;
  /** Server-bound stable source identity. No CDN URLs occupy Mediathek slots. */
  sourceRef?: YoutubeSourceIdentity | YoutubeSourceReference;
  /** At most five server-proven resolutions; a job transports one sourceRef only. */
  sourceRenditions?: YoutubeSourceReference[];
}

// TVDB Types
export interface TvdbData {
  id: number;
  name: string;
  germanName: string | null;
  aliases: TvdbAlias[];
  episodes: TvdbEpisode[];
  /** Explicit language tag for episode titles when base metadata comes from localized TMDB de-DE. */
  episodeNameLanguage?: "de" | "default";
  /** Curated publisher-to-canonical bindings; instance coordinates still require validation. */
  mediathekProgrammes?: MediathekProgrammeBinding[];
  /** Transient provenance only; never persisted as authoritative base metadata. */
  sonarrBlockedCoordinates?: string[];
  /** Validated instance coordinates; base episode values themselves stay untouched. */
  sonarrVerifiedCoordinates?: string[];
  /** Delivery enrollment only; fresh instance state is checked again before RSS. */
  sonarrMonitoredCoordinates?: string[];
  /** Instance-confirmed release identity, separate from localized display names. */
  sonarrReleaseName?: string;
  /** Sonarr seriesType (`standard`, `daily`, `anime`) when known from ArrInventory/Sonarr. */
  seriesType?: "standard" | "daily" | "anime";
  imdbId?: string | null;
  tmdbId?: number | null;
  tvMazeId?: number | null;
  tvRageId?: number | null;
  sonarrUnavailable?: boolean;
}

// TMDB Movie Types
export interface TmdbMovieData {
  tmdbId: number;
  imdbId: string | null;
  title: string; // Original title
  germanTitle: string; // Localized display title; never audio-language evidence
  runtime: number | null; // Runtime in minutes
  releaseDate: string | null;
  /** Explicit source year; do not manufacture a release date from it. */
  productionYear?: number | null;
  aliases?: string[];
}

export interface TvdbAlias {
  language: string;
  name: string;
}

export interface TvdbEpisode {
  name: string;
  /** Verified cross-language alternate episode titles (e.g. Sonarr English title merged onto TMDB de-DE). */
  alternateNames?: string[];
  /** Language provenance of the primary `name` field for conflict-safe cross-language merges. */
  nameLanguage?: "de" | "default";
  /** Metadata episode airdate, independent of source publication/rights and not an explicit-search cutoff. */
  aired: Date | null;
  runtime: number | null;
  seasonNumber: number;
  episodeNumber: number;
  /** Optional TVDB v4 absolute episode number for anime / long-running numbering. */
  absoluteNumber?: number | null;
  metadataSource?: "sonarr";
}

/** TV search identity shared by Newznab routing and the episode-result owner. */
export interface TvSearchContext {
  query: string | null;
  tvdbId: number | null;
  imdbId?: string | null;
  tmdbId?: number | null;
  tvMazeId?: number | null;
  tvRageId?: number | null;
  season: string | null;
  episode: string | null;
}

// Ruleset Types
export type RulesetExtractField = "title" | "description" | "topic" | "url_website";

export interface Ruleset {
  id: number;
  /** Stable database ID when loaded from `GeneratedRuleset`; preserves sibling rulesets per (tvdbId, topic). */
  dbId?: string;
  mediaId: number;
  topic: string;
  priority: number;
  filters: string; // JSON string
  titleRegexRules: string; // JSON string
  episodeRegex: string | null;
  seasonRegex: string | null;
  seasonOffset?: number;
  episodeOffset?: number;
  staticSeason?: number | null;
  seasonMap?: Record<string, number>;
  extractField?: RulesetExtractField;
  matchingStrategy: MatchingStrategy;
  media: Media;
}

interface Media {
  media_id: number;
  media_name: string;
  media_type: string;
  media_tvdbId: number | null;
  media_tmdbId: number | null;
  media_imdbId: string | null;
}

export enum MatchingStrategy {
  ByAbsoluteEpisodeNumber = "ByAbsoluteEpisodeNumber",
  SeasonAndEpisodeNumber = "SeasonAndEpisodeNumber",
  ItemTitleIncludes = "ItemTitleIncludes",
  ItemTitleExact = "ItemTitleExact",
  ItemTitleEqualsAirdate = "ItemTitleEqualsAirdate",
}

export interface Filter {
  attribute: string;
  type: MatchType;
  value: string | number;
  caseInsensitive?: boolean;
}

export enum MatchType {
  ExactMatch = "ExactMatch",
  Contains = "Contains",
  Regex = "Regex",
  NotExactMatch = "NotExactMatch",
  NotContains = "NotContains",
  NotRegex = "NotRegex",
  GreaterThan = "GreaterThan",
  LessThan = "LessThan",
}

export interface TitleRegexRule {
  type: TitleRegexRuleType;
  value?: string;
  field?: string;
  pattern?: string;
  replacement?: string;
}

export enum TitleRegexRuleType {
  Static = "static",
  Regex = "regex",
  Replace = "replace",
}

// Matched Episode Info
export interface MatchedEpisodeInfo {
  episode: TvdbEpisode;
  /** Complete scope of an explicitly verified whole programme or consecutive multi-episode; episode is its first member. */
  pairedEpisodes?: TvdbEpisode[];
  item: ApiResultItem;
  showName: string;
  releaseShowName?: string;
  matchedTitle: string;
  tvdbId: number;
  seriesType?: "standard" | "daily" | "anime";
  imdbId?: string | null;
  tmdbId?: number | null;
  tvMazeId?: number | null;
  tvRageId?: number | null;
  /** Explicit Mediathek match context, separate from the untouched catalogue row. */
  mediathekProgramme?: MediathekProgrammeMatch;
  /** Visible explicit-search review, not permission to enqueue. */
  runtimeConflict?: boolean;
  runtimeTolerancePercent?: number;
}

// Newznab Types
export interface NewznabRss {
  channel: NewznabChannel;
}

interface NewznabChannel {
  title: string;
  description: string;
  response: NewznabResponse;
  items: NewznabItem[];
}

interface NewznabResponse {
  offset: number;
  total: number;
}

export interface NewznabItem {
  title: string;
  guid: NewznabGuid;
  link: string;
  comments: string;
  pubDate: string;
  category: string;
  description: string;
  enclosure: NewznabEnclosure;
  attributes: NewznabAttribute[];
}

interface NewznabGuid {
  isPermaLink: boolean;
  value: string;
}

interface NewznabEnclosure {
  url: string;
  length: number;
  type: string;
}

export interface NewznabAttribute {
  name: string;
  value: string;
}

// Episode Type for title generation
export enum EpisodeType {
  Standard = "standard",
  Daily = "daily",
}

// Helper functions for TvdbData
export function findEpisodeByAirDate(data: TvdbData, airDate: Date): TvdbEpisode | undefined {
  if (Number.isNaN(airDate.getTime())) return undefined;
  const targetYear = airDate.getUTCFullYear();
  const targetMonth = airDate.getUTCMonth();
  const targetDay = airDate.getUTCDate();
  return data.episodes.find((ep) => {
    if (!ep.aired) return false;
    const epDate = new Date(ep.aired);
    if (Number.isNaN(epDate.getTime())) return false;
    return (
      epDate.getUTCFullYear() === targetYear &&
      epDate.getUTCMonth() === targetMonth &&
      epDate.getUTCDate() === targetDay
    );
  });
}

export function findEpisodeBySeasonAndNumber(
  data: TvdbData,
  seasonNumber: number,
  episodeNumber: number
): TvdbEpisode | undefined {
  return data.episodes.find(
    (ep) => ep.seasonNumber === seasonNumber && ep.episodeNumber === episodeNumber
  );
}
