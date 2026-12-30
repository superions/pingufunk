/**
 * SRG-SSR API Client
 *
 * Client for the official SRG-SSR (Swiss Broadcasting Corporation) APIs.
 * Supports SRF, RTS, RSI, RTR, and SWI content.
 *
 * API Documentation: https://developer.srgssr.ch/
 * Product: SRG SSR PUBLIC API V2
 */

import type { RetryOptions } from "@/lib/fetch-retry";
import {
  getCachedSrfStatus,
  getSrfAccessToken,
  getSrfApiCredentials,
  setCachedSrfStatus,
  SRF_VIDEO_API_BASE_URL,
  srfApiRequest,
  type SrfRequestOptions,
} from "./auth";

export { fetchPublicSrfComposition, isAllowedPublicSrfUrl } from "./public-il";
export type { SrfRequestOptions } from "./auth";

export type SrgssrBusinessUnit = "SRF" | "RTS" | "RSI" | "RTR" | "SWI";

interface SrgssrSearchResponse {
  searchResultListMedia?: SrgssrMediaItem[];
  SearchResultListMedia?: SrgssrMediaItem[];
  next?: string;
}

export interface SrgssrMediaItem {
  id: string;
  mediaType: "VIDEO" | "AUDIO";
  vendor: SrgssrBusinessUnit;
  urn: string;
  title: string;
  description?: string;
  imageUrl?: string;
  date: string; // ISO date
  duration: number; // milliseconds
  playableAbroad: boolean;
  type: "EPISODE" | "CLIP" | "TRAILER" | "LIVESTREAM";
  show?: {
    id: string;
    title: string;
    description?: string;
    imageUrl?: string;
  };
  episode?: {
    id: string;
    title: string;
    description?: string;
    seasonNumber?: number;
    episodeNumber?: number;
    publishedDate?: string;
  };
  channel?: {
    id: string;
    title: string;
  };
  analyticsMetadata?: Record<string, string>;
}

export interface SrgssrMediaComposition {
  chapterUrn: string;
  chapterList: SrgssrChapter[];
  show?: {
    id: string;
    title: string;
    description?: string;
  };
}

interface SrgssrChapter {
  id: string;
  mediaType: "VIDEO" | "AUDIO";
  vendor: SrgssrBusinessUnit;
  urn: string;
  title: string;
  description?: string;
  imageUrl?: string;
  duration: number;
  resourceList?: SrgssrResource[];
  subtitleList?: SrgssrSubtitle[];
}

interface SrgssrResource {
  url: string;
  quality: "SD" | "HD" | "HQ";
  protocol: "HLS" | "HTTPS" | "HTTP";
  encoding: string;
  mimeType?: string;
  streaming?: string;
  dvr?: boolean;
  live?: boolean;
  tokenType?: string;
}

interface SrgssrSubtitle {
  locale: string;
  language: string;
  format: string;
  url: string;
}

const VIDEO_URN = /^urn:(srf|rts|rsi|rtr|swi):video:([a-zA-Z0-9-]+)$/;
const MAX_SEARCH_PAGES = 3;

function validateMediaItems(items: unknown, source: string): SrgssrMediaItem[] {
  if (
    !Array.isArray(items) ||
    !items.every(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        (item.mediaType !== "VIDEO" ||
          (typeof item.title === "string" &&
            typeof item.urn === "string" &&
            VIDEO_URN.test(item.urn) &&
            typeof item.date === "string" &&
            Number.isFinite(Date.parse(item.date)) &&
            typeof item.duration === "number" &&
            Number.isFinite(item.duration)))
    )
  ) {
    throw new Error(`Invalid SRF ${source} response`);
  }
  return items;
}

/** Search for videos with optional bounded cursor pagination (`next`) up to `pageSize` results. */
export async function searchVideos(
  query: string,
  businessUnit: SrgssrBusinessUnit = "SRF",
  pageSize = 50,
  options: RetryOptions & { maxPages?: number } = {}
): Promise<SrgssrMediaItem[]> {
  const targetTotal = Math.max(1, Math.min(pageSize, 300));
  const perPage = Math.max(1, Math.min(targetTotal, 100));
  const maxPages = Math.max(1, Math.min(options.maxPages ?? MAX_SEARCH_PAGES, MAX_SEARCH_PAGES));
  const encodedQuery = encodeURIComponent(query);

  let nextEndpoint: string | null =
    `/search?bu=${businessUnit.toLowerCase()}&q=${encodedQuery}&pageSize=${perPage}`;
  const collected: SrgssrMediaItem[] = [];
  const seenUrns = new Set<string>();

  for (let page = 0; page < maxPages && nextEndpoint && collected.length < targetTotal; page++) {
    const response: SrgssrSearchResponse | null = await srfApiRequest<SrgssrSearchResponse>(
      nextEndpoint,
      SRF_VIDEO_API_BASE_URL,
      options
    );
    if (!response) {
      if (page === 0) throw new Error("SRF search failed");
      break;
    }
    const items = validateMediaItems(
      response.searchResultListMedia ?? response.SearchResultListMedia,
      "search"
    );
    for (const item of items) {
      if (seenUrns.has(item.urn)) continue;
      seenUrns.add(item.urn);
      collected.push(item);
      if (collected.length >= targetTotal) break;
    }
    if (typeof response.next === "string" && response.next.startsWith("https://api.srgssr.ch/")) {
      nextEndpoint = response.next;
    } else {
      nextEndpoint = null;
    }
  }

  return collected;
}

/** Get video details including stream URLs. */
export async function getMediaComposition(
  urn: string,
  options: SrfRequestOptions = {}
): Promise<SrgssrMediaComposition | null> {
  const match = urn.match(VIDEO_URN);
  if (!match) return null;
  return srfApiRequest<SrgssrMediaComposition>(
    `/${encodeURIComponent(match[2])}/mediaComposition?bu=${match[1]}`,
    SRF_VIDEO_API_BASE_URL,
    options
  );
}

/** Get latest videos for a business unit. */
export async function getLatestVideos(
  businessUnit: SrgssrBusinessUnit = "SRF",
  pageSize = 50,
  options: RetryOptions = {}
): Promise<SrgssrMediaItem[]> {
  const response = await srfApiRequest<{
    mediaList?: SrgssrMediaItem[];
    MediaList?: SrgssrMediaItem[];
  }>(
    `/latest_episodes?bu=${businessUnit.toLowerCase()}&pageSize=${Math.max(1, Math.min(pageSize, 100))}`,
    SRF_VIDEO_API_BASE_URL,
    options
  );

  if (!response) throw new Error("SRF latest episodes failed");
  const items = response.mediaList ?? response.MediaList;
  return validateMediaItems(items, "latest episodes");
}

/** Select the best HLS streaming URL for a media composition. */
export function getBestStreamUrl(
  composition: SrgssrMediaComposition,
  preferredQuality: "low" | "standard" | "high" = "high"
): string | null {
  if (!composition.chapterList || composition.chapterList.length === 0) return null;
  const chapter =
    composition.chapterList.find((item) => item.urn === composition.chapterUrn) ||
    composition.chapterList[0];
  if (!chapter.resourceList || chapter.resourceList.length === 0) return null;

  const hlsResources = chapter.resourceList.filter((r) => r.protocol === "HLS");
  if (hlsResources.length === 0) return null;
  const qualities =
    preferredQuality === "low"
      ? ["SD", "HQ", "HD"]
      : preferredQuality === "standard"
        ? ["HQ", "HD", "SD"]
        : ["HD", "HQ", "SD"];
  for (const quality of qualities) {
    const resource = hlsResources.find((item) => item.quality === quality);
    if (resource) return resource.url;
  }
  return hlsResources[0].url;
}

/**
 * Check if SRG-SSR OAuth API is configured and working, caching the probe briefly (5 min for
 * healthy, 60 s for failed, keyed by credential hash) so `/api/providers` and Dashboard polling
 * never issue live OAuth token requests on every status read.
 */
export async function checkApiStatus(): Promise<{
  configured: boolean;
  working: boolean;
  error?: string;
}> {
  const credentials = await getSrfApiCredentials();
  if (!credentials) {
    return { configured: false, working: false, error: "API credentials not configured" };
  }
  const cached = getCachedSrfStatus(credentials.credentialHash);
  if (cached) return cached;

  const token = await getSrfAccessToken();
  if (!token) {
    const result = { configured: true, working: false, error: "Failed to obtain access token" };
    setCachedSrfStatus(credentials.credentialHash, result, 60_000);
    return result;
  }

  try {
    const videos = await getLatestVideos("SRF", 1);
    const result = { configured: true, working: videos.length > 0 };
    setCachedSrfStatus(credentials.credentialHash, result, 300_000);
    return result;
  } catch {
    const result = { configured: true, working: false, error: "SRG-SSR request failed" };
    setCachedSrfStatus(credentials.credentialHash, result, 60_000);
    return result;
  }
}
