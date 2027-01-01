/**
 * SRG-SSR API Client
 *
 * Client for the official SRG-SSR (Swiss Broadcasting Corporation) APIs.
 * Supports SRF, RTS, RSI, RTR, and SWI content.
 *
 * API Documentation: https://developer.srgssr.ch/
 * Product: SRG SSR PUBLIC API V2
 */

import { getCredentialSetting } from "@/lib/settings";
import { registerCacheClearHook } from "@/lib/cache";
import { createProcessSingleton } from "@/lib/process-singleton";
import { createHash } from "node:crypto";
import { fetchWithRetry, requestDeadline, type RetryOptions } from "@/lib/fetch-retry";
import { resolveStreamingProxyUrl } from "@/lib/proxy-routing";
import { describeError, logger } from "@/lib/logger";
import { readBoundedProviderJson } from "@/lib/bounded-provider-json";

export { fetchPublicSrfComposition, isAllowedPublicSrfUrl } from "./public-il";

const API_BASE_URL = "https://api.srgssr.ch";
const VIDEO_API_BASE_URL = `${API_BASE_URL}/videometadata/v2`;
const TOKEN_EXPIRY_BUFFER_MS = 60000;

// Business Units
export type SrgssrBusinessUnit = "SRF" | "RTS" | "RSI" | "RTR" | "SWI";

// Token cache shared across Next.js server chunks.
const srfTokenState = createProcessSingleton<{
  cachedToken: { token: string; expiresAt: number; credentialHash: string } | null;
}>("sources.srfToken", () => ({ cachedToken: null }));

/**
 * Get API credentials from settings
 */
async function getApiCredentials(): Promise<{
  consumerKey: string;
  consumerSecret: string;
} | null> {
  const consumerKey = (await getCredentialSetting("api.srgssr.consumerKey"))?.trim();
  const consumerSecret = (await getCredentialSetting("api.srgssr.consumerSecret"))?.trim();

  if (!consumerKey || !consumerSecret) {
    return null;
  }

  return { consumerKey, consumerSecret };
}

export type SrfRequestOptions = RetryOptions & { signal?: AbortSignal };

function buildSrfSignal(signal?: AbortSignal): AbortSignal {
  return signal
    ? AbortSignal.any([AbortSignal.timeout(15000), signal])
    : AbortSignal.timeout(15000);
}

/**
 * Get OAuth2 access token
 * Uses client credentials grant type
 */
async function getAccessToken(options: SrfRequestOptions = {}): Promise<string | null> {
  if (options.signal?.aborted) return null;
  const credentials = await getApiCredentials();
  if (!credentials) {
    logger.error("SRG-SSR", "No API credentials configured");
    return null;
  }
  const credentialHash = createHash("sha256")
    .update(JSON.stringify([credentials.consumerKey, credentials.consumerSecret]))
    .digest("hex");
  if (srfTokenState.cachedToken?.credentialHash !== credentialHash) {
    srfTokenState.cachedToken = null;
  }
  if (
    srfTokenState.cachedToken &&
    Date.now() < srfTokenState.cachedToken.expiresAt - TOKEN_EXPIRY_BUFFER_MS
  ) {
    return srfTokenState.cachedToken.token;
  }

  try {
    const authHeader = Buffer.from(
      `${credentials.consumerKey}:${credentials.consumerSecret}`
    ).toString("base64");

    const deadlineAt = requestDeadline(options);
    const combinedSignal = buildSrfSignal(options.signal);
    const proxyUrl =
      options.proxyUrl !== undefined
        ? options.proxyUrl
        : await resolveStreamingProxyUrl("srf", API_BASE_URL);
    const response = await fetchWithRetry(
      `${API_BASE_URL}/oauth/v1/accesstoken?grant_type=client_credentials`,
      {
        method: "POST",
        redirect: "error",
        signal: combinedSignal,
        headers: {
          Authorization: `Basic ${authHeader}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      },
      { ...options, deadlineAt, maxRetries: options.requestBudget ? 2 : 0, proxyUrl }
    );

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      logger.error("SRG-SSR", `Token request failed: ${response.status}`);
      return null;
    }

    const data = (await readBoundedProviderJson(
      response,
      deadlineAt,
      1024 * 1024,
      combinedSignal
    )) as {
      access_token?: unknown;
      expires_in?: unknown;
    };

    // Validate token response
    if (!data || typeof data.access_token !== "string") {
      logger.error("SRG-SSR", "Token response missing access_token");
      return null;
    }

    const token = data.access_token;
    const expiresIn =
      typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
        ? Math.min(data.expires_in, 86_400)
        : 3600;

    // Cache token
    srfTokenState.cachedToken = {
      token,
      expiresAt: Date.now() + expiresIn * 1000,
      credentialHash,
    };

    logger.info("SRG-SSR", `Obtained access token, expires in ${expiresIn}s`);
    return token;
  } catch (error) {
    logger.error("SRG-SSR", "Token request failed", describeError(error));
    return null;
  }
}

/**
 * Make an authenticated API request
 */
async function apiRequest<T>(
  endpoint: string,
  baseUrl: string = VIDEO_API_BASE_URL,
  options: SrfRequestOptions = {}
): Promise<T | null> {
  if (options.signal?.aborted) return null;
  const deadlineAt = requestDeadline(options);
  const token = await getAccessToken({ ...options, deadlineAt });
  if (!token) {
    return null;
  }

  try {
    const url = `${baseUrl}${endpoint}`;
    logger.info("SRG-SSR", "API request started");

    const combinedSignal = buildSrfSignal(options.signal);
    const proxyUrl =
      options.proxyUrl !== undefined
        ? options.proxyUrl
        : await resolveStreamingProxyUrl("srf", url);
    const response = await fetchWithRetry(
      url,
      {
        redirect: "error",
        signal: combinedSignal,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      },
      { ...options, deadlineAt, maxRetries: options.requestBudget ? 2 : 0, proxyUrl }
    );

    if (!response.ok) {
      logger.error("SRG-SSR", `API request failed: ${response.status}`);
      return null;
    }

    return (await readBoundedProviderJson(
      response,
      deadlineAt,
      8 * 1024 * 1024,
      combinedSignal
    )) as T;
  } catch (error) {
    logger.error("SRG-SSR", "API request failed", describeError(error));
    return null;
  }
}

// ============================================================================
// API Response Types
// ============================================================================

interface SrgssrSearchResponse {
  searchResultListMedia?: SrgssrMediaItem[];
  SearchResultListMedia?: SrgssrMediaItem[];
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

// ============================================================================
// API Methods
// ============================================================================

const VIDEO_URN = /^urn:(srf|rts|rsi|rtr|swi):video:([a-zA-Z0-9-]+)$/;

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
  )
    throw new Error(`Invalid SRF ${source} response`);
  return items;
}

/**
 * Search for videos
 */
export async function searchVideos(
  query: string,
  businessUnit: SrgssrBusinessUnit = "SRF",
  pageSize: number = 50,
  options: RetryOptions = {}
): Promise<SrgssrMediaItem[]> {
  const encodedQuery = encodeURIComponent(query);
  const response = await apiRequest<SrgssrSearchResponse>(
    `/search?bu=${businessUnit.toLowerCase()}&q=${encodedQuery}&pageSize=${Math.max(1, Math.min(pageSize, 100))}`,
    VIDEO_API_BASE_URL,
    options
  );

  if (!response) throw new Error("SRF search failed");
  const items = response.searchResultListMedia ?? response.SearchResultListMedia;
  return validateMediaItems(items, "search");
}

/**
 * Get video details including stream URLs
 */
export async function getMediaComposition(
  urn: string,
  options: SrfRequestOptions = {}
): Promise<SrgssrMediaComposition | null> {
  const match = urn.match(VIDEO_URN);
  if (!match) return null;
  return apiRequest<SrgssrMediaComposition>(
    `/${encodeURIComponent(match[2])}/mediaComposition?bu=${match[1]}`,
    VIDEO_API_BASE_URL,
    options
  );
}

/**
 * Get latest videos for a business unit
 */
export async function getLatestVideos(
  businessUnit: SrgssrBusinessUnit = "SRF",
  pageSize: number = 50,
  options: RetryOptions = {}
): Promise<SrgssrMediaItem[]> {
  const response = await apiRequest<{
    mediaList?: SrgssrMediaItem[];
    MediaList?: SrgssrMediaItem[];
  }>(
    `/latest_episodes?bu=${businessUnit.toLowerCase()}&pageSize=${Math.max(1, Math.min(pageSize, 100))}`,
    VIDEO_API_BASE_URL,
    options
  );

  if (!response) throw new Error("SRF latest episodes failed");
  const items = response.mediaList ?? response.MediaList;
  return validateMediaItems(items, "latest episodes");
}

/**
 * Get the best streaming URL for a video
 * Returns the HLS URL for the highest available quality
 */
export function getBestStreamUrl(
  composition: SrgssrMediaComposition,
  preferredQuality: "low" | "standard" | "high" = "high"
): string | null {
  if (!composition.chapterList || composition.chapterList.length === 0) {
    return null;
  }

  const chapter =
    composition.chapterList.find((item) => item.urn === composition.chapterUrn) ||
    composition.chapterList[0];
  if (!chapter.resourceList || chapter.resourceList.length === 0) {
    return null;
  }

  // Prefer HLS and choose the closest advertised quality. The downloader also
  // limits manifest rendition height to the requested resolution.
  const hlsResources = chapter.resourceList.filter((r) => r.protocol === "HLS");
  if (hlsResources.length === 0) return null;
  const resources = hlsResources;
  const qualities =
    preferredQuality === "low"
      ? ["SD", "HQ", "HD"]
      : preferredQuality === "standard"
        ? ["HQ", "HD", "SD"]
        : ["HD", "HQ", "SD"];
  for (const quality of qualities) {
    const resource = resources.find((item) => item.quality === quality);
    if (resource) return resource.url;
  }
  return resources[0].url;
}

/**
 * Check if SRG-SSR API is configured and working
 */
export async function checkApiStatus(): Promise<{
  configured: boolean;
  working: boolean;
  error?: string;
}> {
  const credentials = await getApiCredentials();
  if (!credentials) {
    return { configured: false, working: false, error: "API credentials not configured" };
  }

  const token = await getAccessToken();
  if (!token) {
    return { configured: true, working: false, error: "Failed to obtain access token" };
  }

  // Try a simple API call
  try {
    const videos = await getLatestVideos("SRF", 1);
    return { configured: true, working: videos.length > 0 };
  } catch {
    return {
      configured: true,
      working: false,
      error: "SRG-SSR request failed",
    };
  }
}

/**
 * Clear the token cache (useful for testing or after credential changes)
 */
function clearTokenCache(): void {
  srfTokenState.cachedToken = null;
}

registerCacheClearHook(clearTokenCache);
