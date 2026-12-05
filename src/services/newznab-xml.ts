import { PRODUCT_NAME } from "@/lib/brand";
import { matchedEpisodeScope } from "@/lib/episode-scope";
import { buildReleaseJobSpec } from "@/lib/job-spec";
import { mediaSourceIdentity } from "@/sources/enrichment-store";
import type { MovieMatchResult } from "@/matching/pipeline";
import { Builder } from "xml2js";
import { selectRenditions, itemForRendition, type QualityPreference } from "./rendition-quality";
export type { QualityPreference } from "./rendition-quality";
import type {
  NewznabRss,
  NewznabItem,
  NewznabAttribute,
  MatchedEpisodeInfo,
  EpisodeType,
  TmdbMovieData,
  ApiResultItem,
} from "@/types";
import { createFakeNzbDownloadUrl } from "./nzb-release";
export { generateFakeNzb } from "./nzb-release";
import {
  applyLanguageEdition,
  buildReleaseGuid,
  formatTitle,
  generateMovieTitle,
  generateTitle,
  getPaddedSeason,
  parseEpisodeFromTitle,
  renditionSuffix,
  withoutSourceResolution,
} from "./release-title";

const XML_BUILDER = new Builder({
  xmldec: { version: "1.0", encoding: "UTF-8" },
  renderOpts: { pretty: true },
});

const MOVIE_CATEGORY_IDS = new Set([
  "2000",
  "2010",
  "2020",
  "2030",
  "2040",
  "2045",
  "2050",
  "2060",
]);
const TV_CATEGORY_IDS = new Set(["5000", "5030", "5040"]);
const ADVERTISED_CATEGORY_IDS = new Set([...MOVIE_CATEGORY_IDS, ...TV_CATEGORY_IDS]);

export function generateAttributes(
  season: string | null,
  categoryValues: string[],
  tvdbId?: number
): NewznabAttribute[] {
  const attributes: NewznabAttribute[] = [];
  for (const categoryValue of categoryValues) {
    attributes.push({ name: "category", value: categoryValue });
  }
  if (season) {
    attributes.push({ name: "season", value: season });
  }
  if (tvdbId) {
    attributes.push({ name: "tvdbid", value: tvdbId.toString() });
  }
  return attributes;
}

export function getEmptyRssResult(offset: number = 0): NewznabRss {
  return {
    channel: {
      title: PRODUCT_NAME,
      description: `${PRODUCT_NAME} API results`,
      response: {
        offset,
        total: 0,
      },
      items: [],
    },
  };
}

export function serializeRss(rss: NewznabRss): string {
  const xmlObj = {
    rss: {
      $: {
        version: "2.0",
        "xmlns:newznab": "http://www.newznab.com/DTD/2010/feeds/attributes/",
      },
      channel: {
        title: rss.channel.title,
        description: rss.channel.description,
        "newznab:response": {
          $: {
            offset: rss.channel.response.offset,
            total: rss.channel.response.total,
          },
        },
        item: rss.channel.items.map((item) => ({
          title: item.title,
          guid: {
            $: { isPermaLink: item.guid.isPermaLink },
            _: item.guid.value,
          },
          link: item.link,
          comments: item.comments,
          pubDate: item.pubDate,
          category: item.category,
          description: item.description,
          enclosure: {
            $: {
              url: item.enclosure.url,
              length: item.enclosure.length,
              type: item.enclosure.type,
            },
          },
          "newznab:attr": item.attributes.map((attr) => ({
            $: { name: attr.name, value: attr.value },
          })),
        })),
      },
    },
  };

  return XML_BUILDER.buildObject(xmlObj);
}

export function convertItemsToRss(items: NewznabItem[], limit: number, offset: number): string {
  if (!items || items.length === 0) {
    return serializeRss(getEmptyRssResult(offset));
  }
  const paginatedItems = items.slice(offset, offset + limit);
  const rss: NewznabRss = {
    channel: {
      title: PRODUCT_NAME,
      description: `${PRODUCT_NAME} API results`,
      response: {
        offset,
        total: items.length,
      },
      items: paginatedItems,
    },
  };
  return serializeRss(rss);
}

export function parseNewznabCategoryIds(categoryParam: string | null): string[] {
  if (!categoryParam) return [];
  return [
    ...new Set(
      categoryParam
        .split(",")
        .map((category) => category.trim())
        .filter((category) => /^\d+$/.test(category))
    ),
  ];
}

export function isMovieCategoryRequest(categoryIds: string[]): boolean {
  return categoryIds.some((categoryId) => MOVIE_CATEGORY_IDS.has(categoryId));
}

export function getValidationRss(requestedCategoryIds: string[], now: Date = new Date()): string {
  const categoryIds = requestedCategoryIds.filter((categoryId) =>
    ADVERTISED_CATEGORY_IDS.has(categoryId)
  );
  const hasMovieCategory = categoryIds.some((categoryId) => MOVIE_CATEGORY_IDS.has(categoryId));
  const hasTvCategory = categoryIds.some((categoryId) => TV_CATEGORY_IDS.has(categoryId));

  if (hasMovieCategory && !categoryIds.includes("2000")) categoryIds.push("2000");
  if (hasTvCategory && !categoryIds.includes("5000")) categoryIds.push("5000");
  if (categoryIds.length === 0) categoryIds.push("2000", "5000");

  const movieOnly =
    categoryIds.some((categoryId) => MOVIE_CATEGORY_IDS.has(categoryId)) &&
    !categoryIds.some((categoryId) => TV_CATEGORY_IDS.has(categoryId));
  const title = movieOnly
    ? "Pingufunk.Validation.2024.1080p.WEB.h264-TEST"
    : "Pingufunk.Validation.S01E01.1080p.WEB.h264-TEST";

  const validationItem: NewznabItem = {
    title,
    guid: {
      isPermaLink: false,
      value: `rundfunkarr-validation-${movieOnly ? "movie" : "tv"}`,
    },
    link: "https://example.invalid/rundfunkarr-validation",
    comments: "https://example.invalid/rundfunkarr-validation",
    pubDate: now.toUTCString(),
    category: movieOnly ? "Movies > HD" : "TV > HD",
    description: "Synthetic result used to validate Pingufunk category support.",
    enclosure: {
      url: "https://example.invalid/rundfunkarr-validation.nzb",
      length: 1_000_000,
      type: "application/x-nzb",
    },
    attributes: [
      ...categoryIds.map((categoryId) => ({ name: "category", value: categoryId })),
      { name: "size", value: "1000000" },
    ],
  };

  return convertItemsToRss([validationItem], 1, 0);
}

function qualityCategory(quality: string, movie: boolean, base: string[]) {
  const kind = movie ? "Movies" : "TV";
  if (quality === "UNKNOWN") return { category: kind, values: base };
  const hd = Number.parseInt(quality) >= 720;
  return {
    category: `${kind} > ${hd ? "HD" : "SD"}`,
    values: [...base, movie ? (hd ? "2040" : "2030") : hd ? "5040" : "5030"],
  };
}

function createRssItem(
  info: MatchedEpisodeInfo,
  quality: string,
  sizeMultiplier: number,
  category: string,
  categoryValues: string[],
  url: string,
  episodeType: EpisodeType,
  qualityIdentity: string
): NewznabItem {
  const adjustedSize = Math.floor(info.item.size * sizeMultiplier);
  const formattedTitle = formatTitle(generateTitle(info, quality, episodeType));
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
  const fakeDownloadUrl = createFakeNzbDownloadUrl({
    title: formattedTitle,
    url,
    mediaExpectations: expectations,
  });
  const item = info.item;

  return {
    title: formattedTitle,
    guid: {
      isPermaLink: false,
      value: buildReleaseGuid(
        item,
        qualityIdentity,
        url,
        `tvdb:${info.tvdbId}:S${info.episode.seasonNumber}${matchedEpisodeScope(info)
          .map((part) => `E${part.episodeNumber}`)
          .join("")}:${episodeType}`
      ),
    },
    link: url,
    comments: item.url_website,
    pubDate: new Date(item.filmlisteTimestamp * 1000).toUTCString(),
    category,
    description: item.description,
    enclosure: {
      url: fakeDownloadUrl,
      length: adjustedSize,
      type: "application/x-nzb",
    },
    attributes: generateAttributes(getPaddedSeason(info.episode), categoryValues, info.tvdbId),
  };
}

function createRssItems(
  info: MatchedEpisodeInfo,
  quality: string,
  sizeMultiplier: number,
  category: string,
  categoryValues: string[],
  url: string,
  qualityIdentity: string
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
      qualityIdentity
    ),
  ];

  if (info.episode.seasonNumber > 1950 && !info.pairedEpisodes) {
    items.push(
      createRssItem(
        info,
        quality,
        sizeMultiplier,
        category,
        categoryValues,
        url,
        "daily" as EpisodeType,
        qualityIdentity
      )
    );
  }
  return items;
}

export function generateRssItems(
  info: MatchedEpisodeInfo,
  qualityPreference: QualityPreference = "all",
  hlsEnabled: boolean = false
): NewznabItem[] {
  const items: NewznabItem[] = [];
  const baseCategories = ["5000", "2000"];

  for (const rendition of selectRenditions(info.item, qualityPreference, hlsEnabled)) {
    const category = qualityCategory(rendition.quality, false, baseCategories);
    const movieCategory = qualityCategory(rendition.quality, true, []);
    items.push(
      ...createRssItems(
        { ...info, item: itemForRendition(info.item, rendition) },
        rendition.quality,
        rendition.multiplier,
        category.category,
        [...category.values, ...movieCategory.values],
        rendition.url,
        rendition.identity
      )
    );
  }
  return items;
}

function generateMovieAttributes(
  categoryValues: string[],
  tmdbId?: number,
  imdbId?: string | null
): NewznabAttribute[] {
  const attributes: NewznabAttribute[] = categoryValues.map((value) => ({
    name: "category",
    value,
  }));
  if (tmdbId) attributes.push({ name: "tmdbid", value: tmdbId.toString() });
  if (imdbId) attributes.push({ name: "imdbid", value: imdbId });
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
  qualityIdentity: string
): NewznabItem {
  const adjustedSize = Math.floor(item.size * sizeMultiplier);
  const formattedTitle = formatTitle(
    applyLanguageEdition(generateMovieTitle(movieData, quality), item)
  );
  const fakeDownloadUrl = createFakeNzbDownloadUrl({
    title: formattedTitle,
    url,
    mediaExpectations: buildReleaseJobSpec(item, url, {
      renditionIdentity: mediaSourceIdentity(
        url,
        item.sourceRef && "selection" in item.sourceRef ? item.sourceRef : undefined
      ),
    }),
  });

  return {
    title: formattedTitle,
    guid: {
      isPermaLink: false,
      value: buildReleaseGuid(item, qualityIdentity, url, "candidate:movie"),
    },
    link: url,
    comments: item.url_website,
    pubDate: new Date(item.filmlisteTimestamp * 1000).toUTCString(),
    category,
    description: item.description,
    enclosure: {
      url: fakeDownloadUrl,
      length: adjustedSize,
      type: "application/x-nzb",
    },
    attributes: generateMovieAttributes(categoryValues, movieData.tmdbId, movieData.imdbId),
  };
}

export function generateMovieRssItems(
  matchResult: MovieMatchResult,
  movieData: TmdbMovieData,
  qualityPreference: QualityPreference = "all",
  hlsEnabled: boolean = false
): NewznabItem[] {
  const items: NewznabItem[] = [];
  const item = matchResult.item;
  const baseCategories = ["2000"];

  for (const rendition of selectRenditions(item, qualityPreference, hlsEnabled)) {
    const category = qualityCategory(rendition.quality, true, baseCategories);
    items.push(
      createMovieRssItem(
        itemForRendition(item, rendition),
        movieData,
        rendition.quality,
        rendition.multiplier,
        category.category,
        category.values,
        rendition.url,
        rendition.identity
      )
    );
  }
  return items;
}

export function generateMatchedMovieRssItems(
  match: MovieMatchResult,
  movie: TmdbMovieData,
  quality: QualityPreference,
  hlsEnabled: boolean
): NewznabItem[] {
  return match.identityVerified === true
    ? generateMovieRssItems(match, movie, quality, hlsEnabled)
    : generateGenericRssItems(match.item, quality, hlsEnabled, "movie");
}

function createGenericRssItem(
  item: ApiResultItem,
  quality: string,
  sizeMultiplier: number,
  category: string,
  categoryValues: string[],
  url: string,
  candidateKind: "movie" | "tv" | undefined,
  qualityIdentity: string
): NewznabItem {
  const adjustedSize = Math.floor(item.size * sizeMultiplier);
  const parsed = parseEpisodeFromTitle(item.title);
  const topic = withoutSourceResolution(item.topic);
  const title = withoutSourceResolution(item.title);
  let rawTitle: string;

  if (candidateKind) {
    rawTitle =
      item.topic === item.title
        ? `${title}.${renditionSuffix(quality)}`
        : `${topic}.${title}.${renditionSuffix(quality)}`;
  } else if (parsed.episodes.length > 0) {
    const seasonPart =
      parsed.season === null ? "" : `S${parsed.season.toString().padStart(2, "0")}`;
    const episodePart = parsed.episodes
      .map((episode) => `E${episode.toString().padStart(2, "0")}`)
      .join("");
    rawTitle = parsed.episodeName
      ? `${topic}.${seasonPart}${episodePart}.${withoutSourceResolution(parsed.episodeName)}.${renditionSuffix(quality)}`
      : `${topic}.${seasonPart}${episodePart}.${renditionSuffix(quality)}`;
  } else {
    rawTitle = `${topic}.${title}.${renditionSuffix(quality)}`;
  }

  const formattedTitle = formatTitle(applyLanguageEdition(rawTitle, item));
  const fakeDownloadUrl = createFakeNzbDownloadUrl({
    title: formattedTitle,
    url,
    mediaExpectations: buildReleaseJobSpec(item, url, {
      renditionIdentity: mediaSourceIdentity(
        url,
        item.sourceRef && "selection" in item.sourceRef ? item.sourceRef : undefined
      ),
    }),
  });

  const attributes: NewznabAttribute[] = categoryValues.map((v) => ({
    name: "category",
    value: v,
  }));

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
      value: buildReleaseGuid(
        item,
        qualityIdentity,
        url,
        candidateKind
          ? `candidate:${candidateKind}`
          : `generic:${parsed.season ?? ""}:${parsed.episodes.join("-")}`
      ),
    },
    link: url,
    comments: item.url_website,
    pubDate: new Date(item.filmlisteTimestamp * 1000).toUTCString(),
    category,
    description: item.description,
    enclosure: {
      url: fakeDownloadUrl,
      length: adjustedSize,
      type: "application/x-nzb",
    },
    attributes,
  };
}

export function generateGenericRssItems(
  item: ApiResultItem,
  qualityPreference: QualityPreference = "all",
  hlsEnabled: boolean = false,
  candidateKind?: "movie" | "tv"
): NewznabItem[] {
  const items: NewznabItem[] = [];
  const movie = candidateKind === "movie";
  const baseCategories = [movie ? "2000" : "5000"];

  for (const rendition of selectRenditions(item, qualityPreference, hlsEnabled)) {
    const category = qualityCategory(rendition.quality, movie, baseCategories);
    items.push(
      createGenericRssItem(
        itemForRendition(item, rendition),
        rendition.quality,
        rendition.multiplier,
        category.category,
        category.values,
        rendition.url,
        candidateKind,
        rendition.identity
      )
    );
  }
  return items;
}

export function getCapabilitiesXml(): string {
  const caps = {
    caps: {
      server: {
        $: {
          version: "1.0",
          title: PRODUCT_NAME,
          strapline: "German Public TV Indexer",
          email: "",
          url: "",
        },
      },
      limits: {
        $: { max: "100", default: "100" },
      },
      registration: {
        $: { available: "no", open: "no" },
      },
      searching: {
        search: { $: { available: "yes", supportedParams: "q" } },
        "tv-search": { $: { available: "yes", supportedParams: "q,tvdbid,season,ep" } },
        "movie-search": { $: { available: "yes", supportedParams: "q,tmdbid,imdbid,year" } },
      },
      categories: {
        category: [
          {
            $: { id: "5000", name: "TV" },
            subcat: [{ $: { id: "5030", name: "TV/SD" } }, { $: { id: "5040", name: "TV/HD" } }],
          },
          {
            $: { id: "2000", name: "Movies" },
            subcat: [
              { $: { id: "2030", name: "Movies/SD" } },
              { $: { id: "2040", name: "Movies/HD" } },
            ],
          },
        ],
      },
    },
  };
  return XML_BUILDER.buildObject(caps);
}
