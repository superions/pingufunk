import { sourceEpoch } from "@/lib/content-dates";
import { matchedEpisodeScope } from "@/lib/episode-scope";
import { buildReleaseJobSpec } from "@/lib/job-spec";
import type { ClassifyLanguageEditionOptions } from "@/lib/language-editions";
import { languageNewznabName } from "@/lib/languages";
import { resolveMediaCategories } from "@/lib/newznab-taxonomy";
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
  parseEpisodeFromTitle,
  renditionSuffix,
  withoutSourceResolution,
} from "@/matching/release-title";
import {
  buildCommonAttributes,
  canonicalImdbId,
  createLazyEnclosure,
  estimateReleaseSizeBytes,
  generateAttributes,
  numericImdbId,
} from "./serializer";

/** Prefer actual broadcast instant over shared full-sync Filmliste header timestamp. */
function releasePubDate(item: ApiResultItem): string {
  const epoch =
    sourceEpoch(item.contentDates?.broadcastAt) ??
    sourceEpoch(item.filmlisteTimestamp) ??
    item.filmlisteTimestamp;
  return new Date(epoch * 1000).toUTCString();
}

function createRssItem(
  info: MatchedEpisodeInfo,
  quality: string,
  sizeMultiplier: number,
  category: string,
  categoryValues: string[],
  url: string,
  episodeType: EpisodeType,
  qualityIdentity: string,
  editionOptions?: ClassifyLanguageEditionOptions
): NewznabItem {
  const scopedEdition: ClassifyLanguageEditionOptions = {
    ...editionOptions,
    renditionUrl: url,
  };
  const adjustedSize = estimateReleaseSizeBytes(info.item, quality, sizeMultiplier);
  const formattedTitle = formatTitle(generateTitle(info, quality, episodeType, scopedEdition));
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
      .join("")}:${episodeType}`,
    scopedEdition
  );
  const pubDate = releasePubDate(item);
  const tvairdate = info.episode.aired
    ? new Date(info.episode.aired).toISOString().slice(0, 10)
    : null;

  const attributes: NewznabAttribute[] = [
    ...buildCommonAttributes({
      categoryValues,
      sizeBytes: adjustedSize,
      guid,
      pubDate,
      quality,
      item,
    }),
    ...generateAttributes(getPaddedSeason(info.episode), [], info.tvdbId, {
      episode: getPaddedEpisode(info.episode),
      tvairdate,
      imdbId: info.imdbId,
      tmdbId: info.tmdbId,
      tvMazeId: info.tvMazeId,
      tvRageId: info.tvRageId,
    }),
  ];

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
  editionOptions?: ClassifyLanguageEditionOptions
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
    Boolean(info.episode.aired) && !Number.isNaN(new Date(info.episode.aired!).getTime());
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
  editionOptions?: ClassifyLanguageEditionOptions
): NewznabItem[] {
  const items: NewznabItem[] = [];

  for (const rendition of selectRenditions(info.item, qualityPreference)) {
    // TV releases strictly emit TV categories (5000-series), never Movie categories (2000-series).
    const resolved = resolveMediaCategories({
      kind: "tv",
      quality: rendition.quality,
      isAnime: info.seriesType === "anime",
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
  editionOptions?: ClassifyLanguageEditionOptions
): NewznabItem {
  const adjustedSize = estimateReleaseSizeBytes(item, quality, sizeMultiplier);
  const movieCodec =
    item.sourceRef && "selection" in item.sourceRef ? item.sourceRef.selection.vcodec : undefined;
  const movieAudioCodec =
    item.sourceRef && "selection" in item.sourceRef ? item.sourceRef.selection.acodec : undefined;
  const scopedEdition: ClassifyLanguageEditionOptions = {
    ...editionOptions,
    renditionUrl: url,
  };
  const formattedTitle = formatTitle(
    applyLanguageEdition(
      generateMovieTitle(movieData, quality, movieCodec, movieAudioCodec),
      item,
      scopedEdition
    )
  );
  const expectations = buildReleaseJobSpec(item, url, {
    renditionIdentity: mediaSourceIdentity(
      url,
      item.sourceRef && "selection" in item.sourceRef ? item.sourceRef : undefined
    ),
  });
  const languageName = languageNewznabName(item.audioLanguage) ?? undefined;
  const guid = buildReleaseGuid(item, qualityIdentity, url, "candidate:movie", scopedEdition);
  const pubDate = releasePubDate(item);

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
  editionOptions?: ClassifyLanguageEditionOptions
): NewznabItem[] {
  const items: NewznabItem[] = [];
  const item = matchResult.item;

  for (const rendition of selectRenditions(item, qualityPreference)) {
    const resolved = resolveMediaCategories({
      kind: "movie",
      quality: rendition.quality,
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
  editionOptions?: ClassifyLanguageEditionOptions
): NewznabItem[] {
  if (match.conflictReason) return [];
  return match.identityVerified === true
    ? generateMovieRssItems(match, movie, quality, editionOptions)
    : generateGenericRssItems(match.item, quality, "movie", editionOptions);
}

function createGenericRssItem(
  item: ApiResultItem,
  quality: string,
  sizeMultiplier: number,
  category: string,
  categoryValues: string[],
  url: string,
  candidateKind: "movie" | "tv" | undefined,
  qualityIdentity: string,
  editionOptions?: ClassifyLanguageEditionOptions
): NewznabItem {
  const adjustedSize = estimateReleaseSizeBytes(item, quality, sizeMultiplier);
  const parsed = parseEpisodeFromTitle(item.title);
  const topic = withoutSourceResolution(item.topic);
  const title = withoutSourceResolution(item.title);
  const codec =
    item.sourceRef && "selection" in item.sourceRef ? item.sourceRef.selection.vcodec : undefined;
  const audioCodec =
    item.sourceRef && "selection" in item.sourceRef ? item.sourceRef.selection.acodec : undefined;
  let rawTitle: string;

  if (candidateKind) {
    rawTitle =
      item.topic === item.title
        ? `${title}.${renditionSuffix(quality, codec, audioCodec)}`
        : `${topic}.${title}.${renditionSuffix(quality, codec, audioCodec)}`;
  } else if (parsed.episodes.length > 0) {
    const seasonPart =
      parsed.season === null ? "" : `S${parsed.season.toString().padStart(2, "0")}`;
    const episodePart = parsed.episodes
      .map((episode) => `E${episode.toString().padStart(2, "0")}`)
      .join("");
    rawTitle = parsed.episodeName
      ? `${topic}.${seasonPart}${episodePart}.${withoutSourceResolution(parsed.episodeName)}.${renditionSuffix(quality, codec, audioCodec)}`
      : `${topic}.${seasonPart}${episodePart}.${renditionSuffix(quality, codec, audioCodec)}`;
  } else {
    rawTitle = `${topic}.${title}.${renditionSuffix(quality, codec, audioCodec)}`;
  }

  const scopedEdition: ClassifyLanguageEditionOptions = {
    ...editionOptions,
    renditionUrl: url,
  };
  const formattedTitle = formatTitle(applyLanguageEdition(rawTitle, item, scopedEdition));
  const expectations = buildReleaseJobSpec(item, url, {
    renditionIdentity: mediaSourceIdentity(
      url,
      item.sourceRef && "selection" in item.sourceRef ? item.sourceRef : undefined
    ),
  });
  const languageName = languageNewznabName(item.audioLanguage) ?? undefined;
  const guid = buildReleaseGuid(
    item,
    qualityIdentity,
    url,
    candidateKind
      ? `candidate:${candidateKind}`
      : `generic:${parsed.season ?? ""}:${parsed.episodes.join("-")}`,
    scopedEdition
  );
  const pubDate = releasePubDate(item);

  const attributes: NewznabAttribute[] = buildCommonAttributes({
    categoryValues,
    sizeBytes: adjustedSize,
    guid,
    pubDate,
    quality,
    item,
  });

  if (!candidateKind && parsed.episodes.length > 0) {
    if (parsed.season !== null) {
      attributes.push({
        name: "season",
        value: parsed.season.toString().padStart(2, "0"),
      });
    }
    attributes.push({
      name: "episode",
      value: parsed.episodes[0].toString().padStart(2, "0"),
    });
  }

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
      },
      adjustedSize
    ),
    attributes,
  };
}

export function generateGenericRssItems(
  item: ApiResultItem,
  qualityPreference: QualityPreference = "all",
  candidateKind?: "movie" | "tv",
  editionOptions?: ClassifyLanguageEditionOptions
): NewznabItem[] {
  const items: NewznabItem[] = [];
  const kind = candidateKind === "movie" ? "movie" : "tv";

  for (const rendition of selectRenditions(item, qualityPreference)) {
    const resolved = resolveMediaCategories({
      kind,
      quality: rendition.quality,
    });
    items.push(
      createGenericRssItem(
        itemForRendition(item, rendition),
        rendition.quality,
        rendition.multiplier,
        resolved.category,
        resolved.categoryIds,
        rendition.url,
        candidateKind,
        rendition.identity,
        editionOptions
      )
    );
  }
  return items;
}
