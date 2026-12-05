import { NextResponse } from "next/server";
import { PRODUCT_NAME } from "@/lib/brand";
import { matchedEpisodeScope } from "@/lib/episode-scope";
import { appendIndexerApiKey, indexerDownloadUrl } from "@/lib/indexer-url";
import { buildReleaseJobSpec } from "@/lib/job-spec";
import { languageNewznabName } from "@/lib/languages";
import {
  KNOWN_NEWZNAB_CATEGORY_IDS,
  MOVIE_CATEGORY_IDS,
  TV_CATEGORY_IDS,
  categoryIdsFromLabel,
  isMovieCategoryRequest,
  matchesRequestedCategories,
  parseNewznabCategoryIds,
  renderCapabilitiesXml,
  resolveMediaCategories,
} from "@/lib/newznab-taxonomy";
import { mediaSourceIdentity } from "@/sources/enrichment-store";
import type { MovieMatchResult } from "@/matching/pipeline";
import { buildXmlDocument } from "@/lib/xml";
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
import { encodeReleaseToken, type NzbRelease } from "./nzb-release";
export { generateFakeNzb } from "./nzb-release";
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
} from "./release-title";

export { parseNewznabCategoryIds, isMovieCategoryRequest };

export type NewznabErrorCode = 100 | 200 | 201 | 202 | 203 | 300 | 900;

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Standard Newznab XML error document (`<error code="..." description="..."/>`). */
export function buildNewznabErrorXml(code: NewznabErrorCode, description: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><error code="${code}" description="${escapeXmlAttr(description)}"/>`;
}

/**
 * Standard Newznab XML error HTTP response:
 * - Protocol / auth / parameter / not-found errors (`100`–`300`) use HTTP 200 so
 *   Sonarr, Radarr and Prowlarr parse `<error code="..."/>` instead of failing on 4xx.
 * - Backend outage / misconfigured credentials (`900`) fail closed with HTTP 503.
 */
export function newznabErrorResponse(
  code: NewznabErrorCode,
  description: string,
  httpStatus: 200 | 503 = code === 900 ? 503 : 200
): NextResponse {
  return new NextResponse(buildNewznabErrorXml(code, description), {
    status: httpStatus,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

const FALLBACK_BITRATE_BPS: Readonly<Record<string, number>> = {
  "2160p": 12_000_000,
  "1080p": 4_500_000,
  "720p": 2_500_000,
  "576p": 1_400_000,
  "480p": 1_000_000,
};

/**
 * Compute deterministic, realistic byte size for `<enclosure length>` and `<newznab:attr name="size">`.
 * Prevents `<enclosure length="0">` on HLS/YouTube releases so standard Sonarr/Radarr Quality
 * Definitions accept releases without requiring a `minSize: 0` override.
 */
export function estimateReleaseSizeBytes(
  item: Pick<ApiResultItem, "size" | "duration" | "bandwidthBps">,
  quality: string,
  sizeMultiplier: number
): number {
  if (Number.isFinite(item.size) && item.size > 0) {
    return Math.max(1, Math.floor(item.size * sizeMultiplier));
  }
  if (Number.isFinite(item.duration) && item.duration > 0) {
    const bps =
      item.bandwidthBps && Number.isFinite(item.bandwidthBps) && item.bandwidthBps > 0
        ? item.bandwidthBps
        : (FALLBACK_BITRATE_BPS[quality] ?? 1_800_000);
    return Math.max(1_048_576, Math.round((bps / 8) * item.duration));
  }
  return 0;
}

function createLazyEnclosure(release: NzbRelease, length: number): NewznabItem["enclosure"] {
  let cachedRelativePath: string | undefined;
  return {
    get url() {
      // Cache only the origin- and apikey-free token path so RSS page snapshots remain
      // safe across changing request origins and authentication channels.
      cachedRelativePath ??= `/api/newznab?t=get&id=${encodeReleaseToken(release)}`;
      return indexerDownloadUrl(cachedRelativePath);
    },
    length,
    type: "application/x-nzb",
  };
}

function numericImdbId(imdbId: string | null | undefined): string | null {
  if (!imdbId) return null;
  const match = /^(?:tt)?(\d{1,12})$/i.exec(imdbId.trim());
  return match ? match[1] : null;
}

function canonicalImdbId(imdbId: string | null | undefined): string | null {
  const digits = numericImdbId(imdbId);
  return digits ? `tt${digits}` : null;
}

function collectSubtitleNames(item: ApiResultItem): string | null {
  const rawList = [
    ...(item.subtitleLanguages ?? []),
    ...(item.subtitleLanguage ? [item.subtitleLanguage] : []),
  ];
  const names = [
    ...new Set(
      rawList
        .map((code) => languageNewznabName(code))
        .filter((name): name is string => name !== null)
    ),
  ];
  return names.length > 0 ? names.join(",") : null;
}

function buildCommonAttributes(options: {
  categoryValues: string[];
  sizeBytes: number;
  guid: string;
  pubDate: string;
  quality: string;
  item: ApiResultItem;
}): NewznabAttribute[] {
  const attrs: NewznabAttribute[] = options.categoryValues.map((value) => ({
    name: "category",
    value,
  }));
  if (options.sizeBytes > 0) attrs.push({ name: "size", value: String(options.sizeBytes) });
  attrs.push({ name: "guid", value: options.guid });
  attrs.push({ name: "files", value: "1" });
  attrs.push({ name: "poster", value: PRODUCT_NAME });
  attrs.push({ name: "usenetdate", value: options.pubDate });
  if (options.quality !== "UNKNOWN") {
    attrs.push({ name: "resolution", value: options.quality });
    const isYoutube =
      options.item.sourceProviderId === "youtube" || options.item.sourceRef !== undefined;
    if (!isYoutube) {
      attrs.push({ name: "video", value: "h264" });
      attrs.push({ name: "audio", value: "aac" });
    }
  }
  const language = languageNewznabName(options.item.audioLanguage);
  if (language) attrs.push({ name: "language", value: language });
  const subs = collectSubtitleNames(options.item);
  if (subs) attrs.push({ name: "subs", value: subs });
  return attrs;
}

export function generateAttributes(
  season: string | null,
  categoryValues: string[],
  tvdbId?: number,
  extra?: {
    episode?: string | null;
    tvairdate?: string | null;
    imdbId?: string | null;
    tmdbId?: number | null;
    tvMazeId?: number | null;
    tvRageId?: number | null;
  }
): NewznabAttribute[] {
  const attributes: NewznabAttribute[] = [];
  for (const categoryValue of categoryValues) {
    attributes.push({ name: "category", value: categoryValue });
  }
  if (season) attributes.push({ name: "season", value: season });
  if (extra?.episode) attributes.push({ name: "episode", value: extra.episode });
  if (extra?.tvairdate) attributes.push({ name: "tvairdate", value: extra.tvairdate });
  if (tvdbId) attributes.push({ name: "tvdbid", value: tvdbId.toString() });
  if (extra?.tmdbId) attributes.push({ name: "tmdbid", value: extra.tmdbId.toString() });
  const imdbNum = numericImdbId(extra?.imdbId);
  const imdbFull = canonicalImdbId(extra?.imdbId);
  if (imdbNum) attributes.push({ name: "imdb", value: imdbNum });
  if (imdbFull) attributes.push({ name: "imdbid", value: imdbFull });
  if (extra?.tvMazeId) attributes.push({ name: "tvmazeid", value: extra.tvMazeId.toString() });
  if (extra?.tvRageId) attributes.push({ name: "rageid", value: extra.tvRageId.toString() });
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
      "@_version": "2.0",
      "@_xmlns:newznab": "http://www.newznab.com/DTD/2010/feeds/attributes/",
      channel: {
        title: rss.channel.title,
        description: rss.channel.description,
        "newznab:response": {
          "@_offset": rss.channel.response.offset,
          "@_total": rss.channel.response.total,
        },
        ...(rss.channel.items.length > 0
          ? {
              item: rss.channel.items.map((item) => ({
                title: item.title,
                guid: {
                  "@_isPermaLink": item.guid.isPermaLink,
                  "#text": item.guid.value,
                },
                link: item.link,
                comments: item.comments,
                pubDate: item.pubDate,
                category: item.category,
                description: item.description,
                enclosure: {
                  "@_url": appendIndexerApiKey(item.enclosure.url),
                  "@_length": item.enclosure.length,
                  "@_type": item.enclosure.type,
                },
                ...(item.attributes.length > 0
                  ? {
                      "newznab:attr": item.attributes.map((attr) => ({
                        "@_name": attr.name,
                        "@_value": attr.value,
                      })),
                    }
                  : {}),
              })),
            }
          : {}),
      },
    },
  };

  return buildXmlDocument(xmlObj);
}

/** Filter Newznab items against requested `cat=` IDs using exact parent↔child taxonomy rules. */
export function filterItemsByCategories(
  items: NewznabItem[],
  requestedCategoryIds?: readonly string[]
): NewznabItem[] {
  if (!requestedCategoryIds || requestedCategoryIds.length === 0) return items;
  return items.filter((item) => {
    const itemCategoryIds = item.attributes
      .filter((attr) => attr.name === "category")
      .map((attr) => attr.value);
    return matchesRequestedCategories(itemCategoryIds, requestedCategoryIds);
  });
}

export function convertItemsToRss(
  items: NewznabItem[],
  limit: number,
  offset: number,
  requestedCategoryIds?: readonly string[]
): string {
  const filtered = filterItemsByCategories(items, requestedCategoryIds);
  if (!filtered || filtered.length === 0) {
    return serializeRss(getEmptyRssResult(offset));
  }
  const paginatedItems = filtered.slice(offset, offset + limit);
  const rss: NewznabRss = {
    channel: {
      title: PRODUCT_NAME,
      description: `${PRODUCT_NAME} API results`,
      response: {
        offset,
        total: filtered.length,
      },
      items: paginatedItems,
    },
  };
  return serializeRss(rss);
}

/** Build a single-item Newznab RSS document for `t=details&id=<token>`. */
export function buildDetailsRss(release: NzbRelease, token: string, now = new Date()): string {
  const category = release.category || "TV";
  const categoryIds = categoryIdsFromLabel(category);
  const sizeBytes =
    typeof release.sizeBytes === "number" &&
    Number.isSafeInteger(release.sizeBytes) &&
    release.sizeBytes > 0
      ? release.sizeBytes
      : 0;
  const pubDate = now.toUTCString();
  const guid = `pingufunk:details:${token.slice(0, 32)}`;
  const attributes: NewznabAttribute[] = [
    ...categoryIds.map((value) => ({ name: "category", value })),
    ...(sizeBytes > 0 ? [{ name: "size", value: String(sizeBytes) }] : []),
    { name: "guid", value: guid },
    { name: "files", value: "1" },
    { name: "poster", value: PRODUCT_NAME },
    { name: "usenetdate", value: pubDate },
    ...(release.language ? [{ name: "language", value: release.language }] : []),
  ];
  const item: NewznabItem = {
    title: release.title,
    guid: { isPermaLink: false, value: guid },
    link: release.url,
    comments: release.url,
    pubDate,
    category,
    description: release.title,
    enclosure: createLazyEnclosure(release, sizeBytes),
    attributes,
  };
  return serializeRss({
    channel: {
      title: PRODUCT_NAME,
      description: `${PRODUCT_NAME} API details`,
      response: { offset: 0, total: 1 },
      items: [item],
    },
  });
}

export function getValidationRss(requestedCategoryIds: string[], now: Date = new Date()): string {
  const categoryIds = requestedCategoryIds.filter((categoryId) =>
    KNOWN_NEWZNAB_CATEGORY_IDS.has(categoryId)
  );
  const hasMovieCategory = categoryIds.some((categoryId) => MOVIE_CATEGORY_IDS.has(categoryId));
  const hasTvCategory = categoryIds.some((categoryId) => TV_CATEGORY_IDS.has(categoryId));

  if (hasMovieCategory && !categoryIds.includes("2000")) categoryIds.push("2000");
  if (hasTvCategory && !categoryIds.includes("5000")) categoryIds.push("5000");
  if (categoryIds.length === 0) categoryIds.push("2000", "5000");

  const validationItem: NewznabItem = {
    title: "Pingufunk.Validation.S01E01.1080p.WEB.h264-TEST",
    guid: {
      isPermaLink: false,
      value: "pingufunk-validation-tv",
    },
    link: "https://example.invalid/pingufunk-validation",
    comments: "https://example.invalid/pingufunk-validation",
    pubDate: now.toUTCString(),
    category: "TV > HD",
    description: "Synthetic result used to validate Pingufunk category support.",
    enclosure: {
      url: "https://example.invalid/pingufunk-validation.nzb",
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
  const adjustedSize = estimateReleaseSizeBytes(info.item, quality, sizeMultiplier);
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
  const pubDate = new Date(item.filmlisteTimestamp * 1000).toUTCString();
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

  if ((info.episode.seasonNumber > 1950 || info.seriesType === "daily") && !info.pairedEpisodes) {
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

  for (const rendition of selectRenditions(info.item, qualityPreference, hlsEnabled)) {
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
        rendition.identity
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
  qualityIdentity: string
): NewznabItem {
  const adjustedSize = estimateReleaseSizeBytes(item, quality, sizeMultiplier);
  const formattedTitle = formatTitle(
    applyLanguageEdition(generateMovieTitle(movieData, quality), item)
  );
  const expectations = buildReleaseJobSpec(item, url, {
    renditionIdentity: mediaSourceIdentity(
      url,
      item.sourceRef && "selection" in item.sourceRef ? item.sourceRef : undefined
    ),
  });
  const languageName = languageNewznabName(item.audioLanguage) ?? undefined;
  const guid = buildReleaseGuid(item, qualityIdentity, url, "candidate:movie");
  const pubDate = new Date(item.filmlisteTimestamp * 1000).toUTCString();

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
  hlsEnabled: boolean = false
): NewznabItem[] {
  const items: NewznabItem[] = [];
  const item = matchResult.item;

  for (const rendition of selectRenditions(item, qualityPreference, hlsEnabled)) {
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
  const adjustedSize = estimateReleaseSizeBytes(item, quality, sizeMultiplier);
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
      : `generic:${parsed.season ?? ""}:${parsed.episodes.join("-")}`
  );
  const pubDate = new Date(item.filmlisteTimestamp * 1000).toUTCString();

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
  hlsEnabled: boolean = false,
  candidateKind?: "movie" | "tv"
): NewznabItem[] {
  const items: NewznabItem[] = [];
  const kind = candidateKind === "movie" ? "movie" : "tv";

  for (const rendition of selectRenditions(item, qualityPreference, hlsEnabled)) {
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
        rendition.identity
      )
    );
  }
  return items;
}

export function getCapabilitiesXml(): string {
  return renderCapabilitiesXml();
}
