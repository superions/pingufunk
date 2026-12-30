import { PRODUCT_NAME } from "@/lib/brand";
import {
  KNOWN_NEWZNAB_CATEGORY_IDS,
  MOVIE_CATEGORY_IDS,
  TV_CATEGORY_IDS,
  categoryIdsFromLabel,
} from "@/lib/newznab-taxonomy";
import { type NzbRelease } from "@/protocol/nzb-release";
import type { NewznabAttribute, NewznabItem } from "@/types";
import {
  canonicalImdbId,
  convertItemsToRss,
  createLazyEnclosure,
  numericImdbId,
  serializeRss,
} from "./serializer";

export function buildDetailsRss(
  release: NzbRelease,
  token: string,
  signingKey: Buffer | string,
  now = new Date()
): string {
  const category = release.category || "TV";
  const categoryIds = categoryIdsFromLabel(category);
  const sizeBytes =
    typeof release.sizeBytes === "number" &&
    Number.isSafeInteger(release.sizeBytes) &&
    release.sizeBytes > 0
      ? release.sizeBytes
      : 0;
  const details = release.details;
  const pubDate =
    details?.pubDate && !Number.isNaN(Date.parse(details.pubDate))
      ? details.pubDate
      : now.toUTCString();
  const guid = details?.guid || `pingufunk:details:${token.slice(0, 32)}`;
  const comments = details?.comments || release.url;
  const imdbNum = numericImdbId(details?.imdbId);
  const imdbFull = canonicalImdbId(details?.imdbId);
  const attributes: NewznabAttribute[] = [
    ...categoryIds.map((value) => ({ name: "category", value })),
    ...(sizeBytes > 0 ? [{ name: "size", value: String(sizeBytes) }] : []),
    { name: "guid", value: guid },
    { name: "files", value: "1" },
    { name: "poster", value: PRODUCT_NAME },
    { name: "usenetdate", value: pubDate },
    ...(details?.resolution ? [{ name: "resolution", value: details.resolution }] : []),
    ...(details?.video ? [{ name: "video", value: details.video }] : []),
    ...(details?.audio ? [{ name: "audio", value: details.audio }] : []),
    ...(release.language ? [{ name: "language", value: release.language }] : []),
    ...(details?.season ? [{ name: "season", value: details.season }] : []),
    ...(details?.episode ? [{ name: "episode", value: details.episode }] : []),
    ...(details?.tvdbId ? [{ name: "tvdbid", value: String(details.tvdbId) }] : []),
    ...(details?.tmdbId ? [{ name: "tmdbid", value: String(details.tmdbId) }] : []),
    ...(imdbNum ? [{ name: "imdb", value: imdbNum }] : []),
    ...(imdbFull ? [{ name: "imdbid", value: imdbFull }] : []),
  ];
  const item: NewznabItem = {
    title: release.title,
    guid: { isPermaLink: false, value: guid },
    link: release.url,
    comments,
    pubDate,
    category,
    description: release.title,
    enclosure: createLazyEnclosure(release, sizeBytes, signingKey),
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

export function getValidationRss(
  requestedCategoryIds: string[],
  now: Date = new Date(),
  mode?: "tv" | "movie"
): string {
  const categoryIds = requestedCategoryIds.filter((categoryId) =>
    KNOWN_NEWZNAB_CATEGORY_IDS.has(categoryId)
  );
  const hasMovieCategory = categoryIds.some((categoryId) => MOVIE_CATEGORY_IDS.has(categoryId));
  const hasTvCategory = categoryIds.some((categoryId) => TV_CATEGORY_IDS.has(categoryId));
  const isMovieValidation =
    mode === "movie" || (mode === undefined && hasMovieCategory && !hasTvCategory);

  if (isMovieValidation) {
    for (const id of ["2000", "2040", "2080"]) {
      if (!categoryIds.includes(id)) categoryIds.push(id);
    }
    const validationItem: NewznabItem = {
      title: "Pingufunk.Validation.2026.1080p.WEB.h264-TEST",
      guid: {
        isPermaLink: false,
        value: "pingufunk-validation-movie",
      },
      link: "https://example.invalid/pingufunk-validation",
      comments: "https://example.invalid/pingufunk-validation",
      pubDate: now.toUTCString(),
      category: "Movies > HD",
      description: "Synthetic movie result used to validate Pingufunk Radarr category support.",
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
