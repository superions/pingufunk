import { matchedEpisodeScope } from "@/lib/episode-scope";
import { buildReleaseJobSpec } from "@/lib/job-spec";
import type { LanguageEditionOptions } from "@/lib/language-editions";
import { languageNewznabName } from "@/lib/languages";
import { resolveMediaCategories } from "@/lib/newznab-taxonomy";
import { isDocumentaryTopic } from "@/lib/ruleset-identity";
import { mediaSourceIdentity } from "@/sources/enrichment-store";
import type { MovieMatchResult } from "@/matching/pipeline";
import {
  selectRenditions,
  itemForRendition,
  type QualityPreference,
} from "@/lib/rendition-quality";
import type {
  EpisodeType,
  NewznabItem,
  NewznabAttribute,
  MatchedEpisodeInfo,
  TmdbMovieData,
  ApiResultItem,
} from "@/types";
import {
  applyLanguageEdition,
  buildReleaseGuid,
  formatTitle,
  generateMovieTitle,
  generateTitle,
  getPaddedEpisode,
  getPaddedSeason,
  resolveItemMediaCodecs,
} from "@/matching/release-title";
import type { NzbReleaseDetails } from "@/protocol/nzb-release";
import {
  buildCommonAttributes,
  canonicalImdbId,
  createLazyEnclosure,
  estimateReleaseSizeBytes,
  generateAttributes,
  numericImdbId,
} from "./serializer";
import {
  generateGenericRssItems,
  resolveDetailsCodecMetadata,
  resolveReleasePubDate,
} from "./item-builder-common";

export { generateGenericRssItems };

function createRssItem(
  info: MatchedEpisodeInfo,
  quality: string,
  sizeMultiplier: number,
  category: string,
  categoryValues: string[],
  url: string,
  episodeType: EpisodeType,
  qualityIdentity: string,
  editionOptions?: LanguageEditionOptions
): NewznabItem {
  const adjustedSize = estimateReleaseSizeBytes(info.item, quality, sizeMultiplier);
  const formattedTitle = formatTitle(generateTitle(info, quality, episodeType, editionOptions));
  const metadataDurationSeconds = info.pairedEpisodes
    ? info.pairedEpisodes.reduce((sum, ep) => sum + (ep.runtime ?? 0) * 60, 0)
    : info.episode.runtime
      ? info.episode.runtime * 60
      : undefined;
  const expectations = buildReleaseJobSpec(info.item, url, {
    renditionIdentity: mediaSourceIdentity(
      url,
      info.item.sourceRef && "selection" in info.item.sourceRef ? info.item.sourceRef : undefined
    ),
    ...(info.mediathekProgramme ? { programmeBinding: info.mediathekProgramme } : {}),
    ...(metadataDurationSeconds ? { metadataDurationSeconds } : {}),
  });
  const item = info.item;
  const languageName = languageNewznabName(item.audioLanguage) ?? undefined;
  const guid = buildReleaseGuid(
    item,
    qualityIdentity,
    url,
    `tvdb:${info.tvdbId}:S${info.episode.seasonNumber}${matchedEpisodeScope(info)
      .map((part) => `E${part.episodeNumber}`)
      .join("")}:${episodeType}`
  );
  const pubDate = resolveReleasePubDate(item);
  const tvairdate = info.episode.aired
    ? new Date(info.episode.aired).toISOString().slice(0, 10)
    : null;
  const season = getPaddedSeason(info.episode);
  const episode = getPaddedEpisode(info.episode);

  const attributes: NewznabAttribute[] = [
    ...buildCommonAttributes({
      categoryValues,
      sizeBytes: adjustedSize,
      guid,
      pubDate,
      quality,
      item,
    }),
    ...generateAttributes(season, [], info.tvdbId, {
      episode,
      tvairdate,
      imdbId: info.imdbId,
      tmdbId: info.tmdbId,
      tvMazeId: info.tvMazeId,
      tvRageId: info.tvRageId,
    }),
  ];

  const details: NzbReleaseDetails = {
    guid,
    pubDate,
    ...(item.url_website ? { comments: item.url_website } : {}),
    tvdbId: info.tvdbId,
    ...(info.tmdbId ? { tmdbId: info.tmdbId } : {}),
    ...(canonicalImdbId(info.imdbId) ? { imdbId: canonicalImdbId(info.imdbId)! } : {}),
    season,
    episode,
    ...resolveDetailsCodecMetadata(item, quality),
  };

  return {
    title: formattedTitle,
    guid: {
      isPermaLink: false,
      value: guid,
    },
    link: url,
    comments: item.url_website,
    pubDate,
    category,
    description: item.description,
    enclosure: createLazyEnclosure(
      {
        title: formattedTitle,
        url,
        mediaExpectations: expectations,
        category,
        ...(languageName ? { language: languageName } : {}),
        ...(adjustedSize > 0 ? { sizeBytes: adjustedSize } : {}),
        details,
      },
      adjustedSize
    ),
    attributes,
  };
}

function createRssItems(
  info: MatchedEpisodeInfo,
  quality: string,
  sizeMultiplier: number,
  category: string,
  categoryValues: string[],
  url: string,
  qualityIdentity: string,
  editionOptions?: LanguageEditionOptions
): NewznabItem[] {
  const items: NewznabItem[] = [
    createRssItem(
      info,
      quality,
      sizeMultiplier,
      category,
      categoryValues,
      url,
      "standard" as EpisodeType,
      qualityIdentity,
      editionOptions
    ),
  ];

  const hasValidAirDate =
    info.episode.aired !== null && !Number.isNaN(new Date(info.episode.aired).getTime());
  if (
    (info.episode.seasonNumber > 1950 || info.seriesType === "daily") &&
    !info.pairedEpisodes &&
    hasValidAirDate
  ) {
    items.push(
      createRssItem(
        info,
        quality,
        sizeMultiplier,
        category,
        categoryValues,
        url,
        "daily" as EpisodeType,
        qualityIdentity,
        editionOptions
      )
    );
  }
  return items;
}

export function generateRssItems(
  info: MatchedEpisodeInfo,
  qualityPreference: QualityPreference = "all",
  editionOptions?: LanguageEditionOptions
): NewznabItem[] {
  const items: NewznabItem[] = [];
  const isDocumentary = isDocumentaryTopic(info.item.topic) || isDocumentaryTopic(info.showName);

  for (const rendition of selectRenditions(info.item, qualityPreference)) {
    // TV releases strictly emit TV categories (5000-series), never Movie categories (2000-series).
    const resolved = resolveMediaCategories({
      kind: "tv",
      quality: rendition.quality,
      isAnime: info.seriesType === "anime",
      isDocumentary,
      isX265: info.item.sourceMediaCodecs?.videoCodec === "hevc",
    });
    items.push(
      ...createRssItems(
        { ...info, item: itemForRendition(info.item, rendition) },
        rendition.quality,
        rendition.multiplier,
        resolved.category,
        resolved.categoryIds,
        rendition.url,
        rendition.identity,
        editionOptions
      )
    );
  }
  return items;
}

function generateMovieAttributes(movieData: TmdbMovieData): NewznabAttribute[] {
  const attributes: NewznabAttribute[] = [];
  if (movieData.tmdbId) attributes.push({ name: "tmdbid", value: movieData.tmdbId.toString() });
  const imdbNum = numericImdbId(movieData.imdbId);
  const imdbFull = canonicalImdbId(movieData.imdbId);
  if (imdbNum) attributes.push({ name: "imdb", value: imdbNum });
  if (imdbFull) attributes.push({ name: "imdbid", value: imdbFull });
  const year =
    movieData.productionYear ??
    (movieData.releaseDate && /^\d{4}/.test(movieData.releaseDate)
      ? Number(movieData.releaseDate.slice(0, 4))
      : null);
  if (year && Number.isSafeInteger(year)) {
    attributes.push({ name: "year", value: String(year) });
  }
  return attributes;
}

function createMovieRssItem(
  item: ApiResultItem,
  movieData: TmdbMovieData,
  quality: string,
  sizeMultiplier: number,
  category: string,
  categoryValues: string[],
  url: string,
  qualityIdentity: string,
  editionOptions?: LanguageEditionOptions
): NewznabItem {
  const adjustedSize = estimateReleaseSizeBytes(item, quality, sizeMultiplier);
  const { videoCodec, audioReleaseTag } = resolveItemMediaCodecs(item);
  const formattedTitle = formatTitle(
    applyLanguageEdition(
      generateMovieTitle(movieData, quality, videoCodec, audioReleaseTag),
      item,
      editionOptions
    )
  );
  const expectations = buildReleaseJobSpec(item, url, {
    renditionIdentity: mediaSourceIdentity(
      url,
      item.sourceRef && "selection" in item.sourceRef ? item.sourceRef : undefined
    ),
  });
  const languageName = languageNewznabName(item.audioLanguage) ?? undefined;
  const guid = buildReleaseGuid(item, qualityIdentity, url, "candidate:movie");
  const pubDate = resolveReleasePubDate(item);
  const imdbFull = canonicalImdbId(movieData.imdbId);

  const details: NzbReleaseDetails = {
    guid,
    pubDate,
    ...(item.url_website ? { comments: item.url_website } : {}),
    ...(movieData.tmdbId ? { tmdbId: movieData.tmdbId } : {}),
    ...(imdbFull ? { imdbId: imdbFull } : {}),
    ...resolveDetailsCodecMetadata(item, quality),
  };

  return {
    title: formattedTitle,
    guid: {
      isPermaLink: false,
      value: guid,
    },
    link: url,
    comments: item.url_website,
    pubDate,
    category,
    description: item.description,
    enclosure: createLazyEnclosure(
      {
        title: formattedTitle,
        url,
        mediaExpectations: expectations,
        category,
        ...(languageName ? { language: languageName } : {}),
        ...(adjustedSize > 0 ? { sizeBytes: adjustedSize } : {}),
        details,
      },
      adjustedSize
    ),
    attributes: [
      ...buildCommonAttributes({
        categoryValues,
        sizeBytes: adjustedSize,
        guid,
        pubDate,
        quality,
        item,
      }),
      ...generateMovieAttributes(movieData),
    ],
  };
}

export function generateMovieRssItems(
  matchResult: MovieMatchResult,
  movieData: TmdbMovieData,
  qualityPreference: QualityPreference = "all",
  editionOptions?: LanguageEditionOptions
): NewznabItem[] {
  const items: NewznabItem[] = [];
  const item = matchResult.item;

  for (const rendition of selectRenditions(item, qualityPreference)) {
    const resolved = resolveMediaCategories({
      kind: "movie",
      quality: rendition.quality,
      isX265: item.sourceMediaCodecs?.videoCodec === "hevc",
    });
    items.push(
      createMovieRssItem(
        itemForRendition(item, rendition),
        movieData,
        rendition.quality,
        rendition.multiplier,
        resolved.category,
        resolved.categoryIds,
        rendition.url,
        rendition.identity,
        editionOptions
      )
    );
  }
  return items;
}

export function generateMatchedMovieRssItems(
  match: MovieMatchResult,
  movie: TmdbMovieData,
  quality: QualityPreference,
  editionOptions?: LanguageEditionOptions
): NewznabItem[] {
  if (match.identityVerified === true) {
    return generateMovieRssItems(match, movie, quality, editionOptions);
  }
  // Never pass an explicit remake year_conflict or runtime_outside_tolerance through as a generic RSS release.
  if (match.conflictReason) {
    return [];
  }
  return generateGenericRssItems(match.item, quality, "movie", editionOptions);
}
