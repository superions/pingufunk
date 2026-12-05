import { Builder } from "xml2js";
import { PRODUCT_NAME } from "./brand";

export interface NewznabSubcategory {
  readonly id: string;
  readonly name: string;
}

export interface NewznabCategoryGroup {
  readonly id: string;
  readonly name: string;
  readonly subcats: readonly NewznabSubcategory[];
}

/**
 * Complete standardized Newznab / Torznab / Prowlarr category hierarchy.
 * Single Source of Truth for `<caps>`, category filtering, and release mapping.
 */
export const NEWZNAB_CATEGORIES: readonly NewznabCategoryGroup[] = [
  {
    id: "1000",
    name: "Console",
    subcats: [
      { id: "1010", name: "NDS" },
      { id: "1020", name: "PSP" },
      { id: "1030", name: "Wii" },
      { id: "1040", name: "Xbox" },
      { id: "1050", name: "Xbox 360" },
      { id: "1060", name: "Wiiware" },
      { id: "1070", name: "Xbox 360 DLC" },
      { id: "1080", name: "PS3" },
      { id: "1090", name: "Other" },
      { id: "1110", name: "3DS" },
      { id: "1120", name: "PS Vita" },
      { id: "1130", name: "WiiU" },
      { id: "1140", name: "Xbox One" },
      { id: "1180", name: "PS4" },
    ],
  },
  {
    id: "2000",
    name: "Movies",
    subcats: [
      { id: "2010", name: "Foreign" },
      { id: "2020", name: "Other" },
      { id: "2030", name: "SD" },
      { id: "2040", name: "HD" },
      { id: "2045", name: "UHD" },
      { id: "2050", name: "BluRay" },
      { id: "2060", name: "3D" },
      { id: "2070", name: "DVD" },
      { id: "2080", name: "WEB-DL" },
      { id: "2090", name: "x265" },
    ],
  },
  {
    id: "3000",
    name: "Audio",
    subcats: [
      { id: "3010", name: "MP3" },
      { id: "3020", name: "Video" },
      { id: "3030", name: "Audiobook" },
      { id: "3040", name: "Lossless" },
      { id: "3050", name: "Other" },
      { id: "3060", name: "Foreign" },
    ],
  },
  {
    id: "4000",
    name: "PC",
    subcats: [
      { id: "4010", name: "0day" },
      { id: "4020", name: "ISO" },
      { id: "4030", name: "Mac" },
      { id: "4040", name: "Mobile-Other" },
      { id: "4050", name: "Games" },
      { id: "4060", name: "Mobile-iOS" },
      { id: "4070", name: "Mobile-Android" },
    ],
  },
  {
    id: "5000",
    name: "TV",
    subcats: [
      { id: "5010", name: "WEB-DL" },
      { id: "5020", name: "Foreign" },
      { id: "5030", name: "SD" },
      { id: "5040", name: "HD" },
      { id: "5045", name: "UHD" },
      { id: "5050", name: "Other" },
      { id: "5060", name: "Sport" },
      { id: "5070", name: "Anime" },
      { id: "5080", name: "Documentary" },
      { id: "5090", name: "x265" },
    ],
  },
  {
    id: "6000",
    name: "XXX",
    subcats: [
      { id: "6010", name: "DVD" },
      { id: "6020", name: "WMV" },
      { id: "6030", name: "XviD" },
      { id: "6040", name: "x264" },
      { id: "6045", name: "UHD" },
      { id: "6050", name: "Pack" },
      { id: "6060", name: "ImgSet" },
      { id: "6070", name: "Other" },
      { id: "6080", name: "SD" },
      { id: "6090", name: "WEB-DL" },
    ],
  },
  {
    id: "7000",
    name: "Books",
    subcats: [
      { id: "7010", name: "Mags" },
      { id: "7020", name: "EBook" },
      { id: "7030", name: "Comics" },
      { id: "7040", name: "Technical" },
      { id: "7050", name: "Other" },
      { id: "7060", name: "Foreign" },
    ],
  },
  {
    id: "8000",
    name: "Other",
    subcats: [
      { id: "8010", name: "Misc" },
      { id: "8020", name: "Hashed" },
    ],
  },
] as const;

const PARENT_BY_ID = new Map<string, string>();
const CHILDREN_BY_PARENT = new Map<string, readonly string[]>();
const ALL_KNOWN_IDS = new Set<string>();
const MOVIE_IDS = new Set<string>();
const TV_IDS = new Set<string>();

for (const group of NEWZNAB_CATEGORIES) {
  ALL_KNOWN_IDS.add(group.id);
  PARENT_BY_ID.set(group.id, group.id);
  const childIds = group.subcats.map((sub) => sub.id);
  CHILDREN_BY_PARENT.set(group.id, childIds);
  if (group.id === "2000") MOVIE_IDS.add(group.id);
  if (group.id === "5000") TV_IDS.add(group.id);
  for (const sub of group.subcats) {
    ALL_KNOWN_IDS.add(sub.id);
    PARENT_BY_ID.set(sub.id, group.id);
    if (group.id === "2000") MOVIE_IDS.add(sub.id);
    if (group.id === "5000") TV_IDS.add(sub.id);
  }
}

export const KNOWN_NEWZNAB_CATEGORY_IDS: ReadonlySet<string> = ALL_KNOWN_IDS;
export const MOVIE_CATEGORY_IDS: ReadonlySet<string> = MOVIE_IDS;
export const TV_CATEGORY_IDS: ReadonlySet<string> = TV_IDS;

/** Parse comma-separated numeric Newznab category IDs (e.g. `cat=5000,5040`). */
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

/** Return the top-level Newznab parent ID (`2040` -> `2000`, `5000` -> `5000`) or null if unknown. */
export function getParentCategoryId(categoryId: string): string | null {
  return PARENT_BY_ID.get(categoryId) ?? null;
}

/** Expand parent category IDs into parent + all child subcategory IDs; keep leaf IDs exact. */
export function expandCategoryIds(categoryIds: readonly string[]): Set<string> {
  const expanded = new Set<string>();
  for (const id of categoryIds) {
    expanded.add(id);
    const children = CHILDREN_BY_PARENT.get(id);
    if (children) {
      for (const child of children) expanded.add(child);
    }
  }
  return expanded;
}

/**
 * Exact Newznab category filter:
 * - Empty `requestedIds` matches everything.
 * - Parent request (e.g. `5000`) matches any item carrying `5000` or a `50xx` child.
 * - Specific child request (e.g. `5040`) matches ONLY items carrying `5040` (not `5030` SD).
 */
export function matchesRequestedCategories(
  itemCategoryIds: readonly string[],
  requestedIds: readonly string[]
): boolean {
  if (requestedIds.length === 0) return true;
  if (itemCategoryIds.length === 0) return false;
  const expanded = expandCategoryIds(requestedIds);
  return itemCategoryIds.some((id) => expanded.has(id));
}

export interface CategoryScope {
  hasMovie: boolean;
  hasTv: boolean;
  hasOther: boolean;
  isEmpty: boolean;
}

/** Classify which domains a `cat=` request targets so mixed `2000,5000` serves both without dropping TV. */
export function classifyCategoryScope(requestedIds: readonly string[]): CategoryScope {
  if (requestedIds.length === 0) {
    return { hasMovie: false, hasTv: false, hasOther: false, isEmpty: true };
  }
  let hasMovie = false;
  let hasTv = false;
  let hasOther = false;
  for (const id of requestedIds) {
    const parent = getParentCategoryId(id);
    if (parent === "2000") hasMovie = true;
    else if (parent === "5000") hasTv = true;
    else hasOther = true;
  }
  return { hasMovie, hasTv, hasOther, isEmpty: false };
}

export function isMovieCategoryRequest(categoryIds: readonly string[]): boolean {
  return classifyCategoryScope(categoryIds).hasMovie;
}

export function isTvCategoryRequest(categoryIds: readonly string[]): boolean {
  return classifyCategoryScope(categoryIds).hasTv;
}

export interface MediaCategoryInput {
  kind: "movie" | "tv";
  quality: string;
  isWebDl?: boolean;
  isAnime?: boolean;
  isDocumentary?: boolean;
  isSport?: boolean;
  isForeign?: boolean;
  isX265?: boolean;
}

/**
 * Deterministically map a media release to canonical Newznab categories.
 * TV releases NEVER emit `2000`-series Movie categories and Movies NEVER emit `5000`-series TV categories.
 */
export function resolveMediaCategories(input: MediaCategoryInput): {
  category: string;
  categoryIds: string[];
} {
  const isMovie = input.kind === "movie";
  const parentId = isMovie ? "2000" : "5000";
  const parentName = isMovie ? "Movies" : "TV";
  const ids = new Set<string>([parentId]);

  const parsedHeight = Number.parseInt(input.quality, 10);
  let labelSuffix: string | null = null;
  if (input.quality !== "UNKNOWN" && Number.isFinite(parsedHeight) && parsedHeight > 0) {
    if (parsedHeight >= 2160) {
      ids.add(isMovie ? "2045" : "5045");
      labelSuffix = "UHD";
    } else if (parsedHeight >= 720) {
      ids.add(isMovie ? "2040" : "5040");
      labelSuffix = "HD";
    } else {
      ids.add(isMovie ? "2030" : "5030");
      labelSuffix = "SD";
    }
  }

  // Mediathek / streaming releases are WEB-DL by nature unless explicitly disabled.
  if (input.isWebDl !== false && input.quality !== "UNKNOWN") {
    ids.add(isMovie ? "2080" : "5010");
  }
  if (!isMovie && input.isAnime) ids.add("5070");
  if (!isMovie && input.isDocumentary) ids.add("5080");
  if (!isMovie && input.isSport) ids.add("5060");
  if (input.isForeign) ids.add(isMovie ? "2010" : "5020");
  if (input.isX265) ids.add(isMovie ? "2090" : "5090");

  return {
    category: labelSuffix ? `${parentName} > ${labelSuffix}` : parentName,
    categoryIds: [...ids],
  };
}

/**
 * Resolve a stored Newznab category label (e.g. `TV > SD`, `Movies > UHD`, `TV > Documentary`,
 * or bare `Movies` / `TV`) back to its canonical Newznab category IDs without stamping HD by default.
 */
export function categoryIdsFromLabel(category: string): string[] {
  const trimmed = category.trim();
  const [rawParent, rawSub] = trimmed.split(">").map((part) => part.trim());
  const lowerParent = (rawParent ?? "").toLowerCase();
  const lowerSub = (rawSub ?? "").toLowerCase();

  const group = NEWZNAB_CATEGORIES.find((entry) => entry.name.toLowerCase() === lowerParent);
  if (!group) {
    return lowerParent.startsWith("movie") ? ["2000"] : ["5000"];
  }
  if (!lowerSub) {
    return [group.id];
  }

  const sub = group.subcats.find((entry) => entry.name.toLowerCase() === lowerSub);
  if (!sub) {
    return [group.id];
  }

  const ids = [group.id, sub.id];
  // Resolution-qualified Movies/TV labels produced by resolveMediaCategories also carry WEB-DL.
  if (group.id === "2000" && (sub.id === "2030" || sub.id === "2040" || sub.id === "2045")) {
    ids.push("2080");
  } else if (group.id === "5000" && (sub.id === "5030" || sub.id === "5040" || sub.id === "5045")) {
    ids.push("5010");
  }
  return ids;
}

const CAPS_XML_BUILDER = new Builder({
  xmldec: { version: "1.0", encoding: "UTF-8" },
  renderOpts: { pretty: false },
});

/** Single canonical `<caps>` renderer shared by `/api/newznab?t=caps` and `/api/newznab/api?t=caps`. */
export function renderCapabilitiesXml(options?: {
  title?: string;
  url?: string;
  strapline?: string;
}): string {
  const caps = {
    caps: {
      server: {
        $: {
          version: "1.0",
          title: options?.title ?? PRODUCT_NAME,
          strapline: options?.strapline ?? "German Public Mediathek Indexer",
          email: "",
          url: options?.url ?? "",
        },
      },
      limits: {
        $: { max: "5000", default: "100" },
      },
      registration: {
        $: { available: "no", open: "no" },
      },
      searching: {
        search: { $: { available: "yes", supportedParams: "q" } },
        "tv-search": {
          $: {
            available: "yes",
            supportedParams: "q,tvdbid,imdbid,tmdbid,tvmazeid,rid,season,ep",
          },
        },
        "movie-search": {
          $: { available: "yes", supportedParams: "q,imdbid,tmdbid,year,genre" },
        },
        "audio-search": { $: { available: "no", supportedParams: "" } },
        "book-search": { $: { available: "no", supportedParams: "" } },
      },
      categories: {
        category: NEWZNAB_CATEGORIES.map((group) => ({
          $: { id: group.id, name: group.name },
          subcat: group.subcats.map((sub) => ({
            $: { id: sub.id, name: sub.name },
          })),
        })),
      },
    },
  };
  return CAPS_XML_BUILDER.buildObject(caps);
}
