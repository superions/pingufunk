import type { ApiResultItem } from "@/types";

/** Return an SRF URN only for the stable video references emitted by our provider. */
export function srfUrnFromUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== "www.srf.ch") return null;
    const match = url.pathname.match(/^\/play\/tv\/redirect\/detail\/([a-zA-Z0-9-]+)$/);
    return match ? `urn:srf:video:${match[1]}` : null;
  } catch {
    return null;
  }
}

const SRF_SYNTHETIC_URN_PATTERN =
  /^srgssr:urn:srf:video:[A-Za-z0-9-]{4,128}(?:#rundfunkarr-height=(?:480|720|1080))?$/;

/** Match synthetic SRG-SSR URN references that must be resolved to HTTPS HLS URLs before download. */
export function isSrfSyntheticUrnUrl(value: string): boolean {
  return SRF_SYNTHETIC_URN_PATTERN.test(value);
}

function isHlsUrl(value: string): boolean {
  try {
    return new URL(value).pathname.toLowerCase().endsWith(".m3u8");
  } catch {
    return false;
  }
}

export function isStreamingUrl(value: string): boolean {
  return isHlsUrl(value) || srfUrnFromUrl(value) !== null || isSrfSyntheticUrnUrl(value);
}

/** Supported transports are always eligible; the legacy argument is ignored. */
export function isRenditionAllowed(value: string, _hlsEnabled = true): boolean {
  if (!value || /\s/.test(value)) return false;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export type StreamHeight = 480 | 720 | 1080;

/** Keep the requested rendition with a stable URL through NZB and queue storage. */
export function withStreamQuality(value: string, quality: "low" | "standard" | "high"): string {
  const url = new URL(value);
  url.hash = `rundfunkarr-height=${quality === "low" ? 480 : quality === "standard" ? 720 : 1080}`;
  return url.toString();
}

export function getStreamHeight(value: string): StreamHeight | undefined {
  const match = value.match(/#rundfunkarr-height=(480|720|1080)$/);
  return match ? (Number(match[1]) as StreamHeight) : undefined;
}

/** Skip catalogue items with no usable rendition URL or below the configured minimum duration. */
export function shouldSkipItem(
  item: Pick<ApiResultItem, "url_video" | "url_video_low" | "url_video_hd" | "duration">,
  minDuration: number,
  hlsEnabled = false
): boolean {
  if (
    ![item.url_video, item.url_video_low, item.url_video_hd].some((url) =>
      isRenditionAllowed(url, hlsEnabled)
    )
  ) {
    return true;
  }
  if (minDuration > 0 && item.duration < minDuration) return true;
  return false;
}
