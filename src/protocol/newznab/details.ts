import { PRODUCT_NAME } from "@/lib/brand";
import {
  KNOWN_NEWZNAB_CATEGORY_IDS,
  MOVIE_CATEGORY_IDS,
  TV_CATEGORY_IDS,
  categoryIdsFromLabel,
} from "@/lib/newznab-taxonomy";
import { type NzbRelease } from "@/protocol/nzb-release";
import type { NewznabAttribute, NewznabItem } from "@/types";
import { convertItemsToRss, createLazyEnclosure, serializeRss } from "./serializer";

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

  const isMovieOnly = hasMovieCategory && !hasTvCategory;
  const validationItem: NewznabItem = {
    title: isMovieOnly
      ? "Pingufunk.Validation.2024.1080p.WEB.h264-TEST"
      : "Pingufunk.Validation.S01E01.1080p.WEB.h264-TEST",
    guid: {
      isPermaLink: false,
      value: isMovieOnly ? "pingufunk-validation-movie" : "pingufunk-validation-tv",
    },
    link: "https://example.invalid/pingufunk-validation",
    comments: "https://example.invalid/pingufunk-validation",
    pubDate: now.toUTCString(),
    category: isMovieOnly ? "Movies > HD" : "TV > HD",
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
