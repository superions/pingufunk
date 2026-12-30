import { NextResponse } from "next/server";
import { PRODUCT_NAME } from "@/lib/brand";
import {
  appendIndexerApiKey,
  getIndexerBaseUrl,
  getReleaseSigningKeyFromContext,
  indexerDownloadUrl,
} from "@/lib/indexer-url";
import { languageNewznabName } from "@/lib/languages";
import {
  matchesRequestedCategories,
  parseNewznabCategoryIds,
  renderCapabilitiesXml,
} from "@/lib/newznab-taxonomy";
import { buildXmlDocument, escapeXml } from "@/lib/xml";
import { resolveItemMediaCodecs } from "@/matching/release-title";
import type { ApiResultItem, NewznabRss, NewznabItem, NewznabAttribute } from "@/types";
import { encodeReleaseToken, ReleaseTokenError, type NzbRelease } from "@/protocol/nzb-release";

export { parseNewznabCategoryIds };

export type NewznabErrorCode = 100 | 200 | 201 | 202 | 203 | 300 | 900;

/** Standard Newznab XML error document (`<error code="..." description="..."/>`). */
function buildNewznabErrorXml(code: NewznabErrorCode, description: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><error code="${code}" description="${escapeXml(description)}"/>`;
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

export function createLazyEnclosure(
  release: NzbRelease,
  length: number,
  explicitSigningKey?: Buffer | string
): NewznabItem["enclosure"] {
  let cachedKey: Buffer | string | undefined;
  let cachedRelativePath: string | undefined;
  return {
    get url() {
      const signingKey = explicitSigningKey ?? getReleaseSigningKeyFromContext();
      if (!signingKey) {
        throw new ReleaseTokenError("Missing release signing key context");
      }
      // Cache only the origin- and apikey-free token path per active signing key so RSS
      // page snapshots never freeze a stale key or leak request-specific credentials.
      if (cachedRelativePath === undefined || cachedKey !== signingKey) {
        cachedKey = signingKey;
        cachedRelativePath = `/api/newznab?t=get&id=${encodeReleaseToken(release, signingKey)}`;
      }
      return indexerDownloadUrl(cachedRelativePath);
    },
    length,
    type: "application/x-nzb",
  };
}

export function numericImdbId(imdbId: string | null | undefined): string | null {
  if (!imdbId) return null;
  const match = /^(?:tt)?(\d{1,12})$/i.exec(imdbId.trim());
  return match ? match[1] : null;
}

export function canonicalImdbId(imdbId: string | null | undefined): string | null {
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

export function buildCommonAttributes(options: {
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
    const { videoCodec, audioCodec } = resolveItemMediaCodecs(options.item);
    if (videoCodec || !isYoutube) {
      attrs.push({ name: "video", value: videoCodec ?? "h264" });
    }
    if (audioCodec || !isYoutube) {
      attrs.push({ name: "audio", value: audioCodec ?? "aac" });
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
function filterItemsByCategories(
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

export function getCapabilitiesXml(): string {
  const baseUrl = getIndexerBaseUrl()?.replace(/\/+$/, "") ?? "";
  return renderCapabilitiesXml(baseUrl ? { url: baseUrl } : undefined);
}
