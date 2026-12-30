import { isPrivateOrLoopbackHostname } from "@/lib/ip-safety";
import type { ZdfChannelBrand, ZdfNormalizedWebsite } from "./types";

const ZDF_CHANNELS = new Set(["zdf", "zdfneo", "zdfinfo", "zdftivi", "3sat"]);

/** Strict SSRF host allowlist for metadata/page/PTMD fetches (never for CDN media streams). */
const ALLOWED_ZDF_METADATA_HOSTS = new Set([
  "www.zdf.de",
  "www.3sat.de",
  "api.zdf.de",
  "api.3sat.de",
]);

const WEBSITE_HOST_MAP: Record<
  string,
  { host: "www.zdf.de" | "www.3sat.de"; brand: ZdfChannelBrand }
> = {
  "www.zdf.de": { host: "www.zdf.de", brand: "zdf" },
  "zdf.de": { host: "www.zdf.de", brand: "zdf" },
  "www.3sat.de": { host: "www.3sat.de", brand: "3sat" },
  "3sat.de": { host: "www.3sat.de", brand: "3sat" },
};

export function isZdfChannel(channel: string | null | undefined): boolean {
  if (!channel) return false;
  return ZDF_CHANNELS.has(channel.trim().toLowerCase());
}

/** Strict SSRF boundary for ZDF/3sat metadata & PTMD endpoints: HTTPS only, no credentials/ports. */
export function isAllowedZdfMetadataUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      ALLOWED_ZDF_METADATA_HOSTS.has(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

/** Non-video website root segments excluded from ZDF/3sat content page resolution. */
const NON_VIDEO_ZDF_ROOTS = new Set([
  "impressum",
  "datenschutz",
  "kontakt",
  "hilfe",
  "faq",
  "suche",
  "search",
  "login",
  "mein-zdf",
  "newsletter",
  "barrierefreiheit",
  "nutzungsbedingungen",
  "agb",
  "presse",
  "karriere",
  "unternehmen",
  "ueber-uns",
  "service",
  "programm",
  "live-tv",
  "tv-programm",
  "teletext",
  "apps",
  "sitemap",
  "robots.txt",
  "favicon.ico",
  "api",
  "_next",
  "static",
  "assets",
  "images",
]);

const NON_VIDEO_ASSET_EXT_RE =
  /\.(?:css|js|mjs|map|json|xml|png|jpe?g|gif|webp|svg|ico|pdf|txt|woff2?|ttf|eot)$/i;
const VALID_ZDF_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const ZDF_AKAMAI_MIRRORS = new Set(["rodlzdf-a.akamaihd.net", "nrodlzdf-a.akamaihd.net"]);

/**
 * Normalize modern ZDF App Router paths (any non-excluded 2+ segment content route),
 * historical ZDF (`...-100.html`), and 3sat website URLs into a canonical HTTPS metadata URL.
 */
export function normalizeZdfWebsiteUrl(raw: string): ZdfNormalizedWebsite | null {
  if (!raw || /\s/.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password) {
    return null;
  }
  const mapped = WEBSITE_HOST_MAP[parsed.hostname.toLowerCase()];
  if (!mapped) return null;

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (!cleanPath || cleanPath === "/") return null;
  const segments = cleanPath.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  if (
    segments.some(
      (segment) => segment === "." || segment === ".." || !VALID_ZDF_SEGMENT_RE.test(segment)
    )
  ) {
    return null;
  }

  const rootSegment = segments[0].toLowerCase().replace(/\.html$/i, "");
  if (NON_VIDEO_ZDF_ROOTS.has(rootSegment)) return null;
  if (NON_VIDEO_ASSET_EXT_RE.test(cleanPath)) return null;

  const isLegacyHtml = /\.html$/i.test(cleanPath);
  const lastSegment = segments[segments.length - 1];
  const slug = isLegacyHtml ? lastSegment.replace(/\.html$/i, "") : lastSegment;
  if (!slug || !VALID_ZDF_SEGMENT_RE.test(slug)) return null;

  // Accept any 2+ segment ZDF App Router content route (excluding static/service roots),
  // legacy `*.html` content pages, and 3sat content paths.
  const isRecognizedZdfPath = mapped.brand === "3sat" || isLegacyHtml || segments.length >= 2;
  if (!isRecognizedZdfPath) return null;

  // Canonical document ID is preserved for legacy `-100.html` URLs and ZDF slug identifiers.
  const canonicalId = isLegacyHtml ? slug : slug.length >= 6 ? slug : null;

  return {
    url: `https://${mapped.host}${cleanPath}`,
    brand: mapped.brand,
    host: mapped.host,
    slug,
    canonicalId,
    isLegacyHtml,
  };
}

/** Resolve a relative or protocol-prefixed PTMD/metadata URL against the strict ZDF/3sat allowlist. */
export function resolveSafeZdfMetadataUrl(raw: string, base: string): string | null {
  if (!raw || /\s/.test(raw)) return null;
  let candidate = raw.trim();
  // Normalize known ZDF relative API paths (e.g. `/tmd/2/ngplayer_2_5/...`) to api.zdf.de / api.3sat.de.
  if (candidate.startsWith("/tmd/") || candidate.startsWith("/content/")) {
    const apiHost = /3sat\.de/i.test(base) ? "https://api.3sat.de" : "https://api.zdf.de";
    candidate = `${apiHost}${candidate}`;
  }
  try {
    const resolved = new URL(candidate, base);
    resolved.hash = "";
    const href = resolved.toString();
    return isAllowedZdfMetadataUrl(href) ? href : null;
  } catch {
    return null;
  }
}

/** Safe HTTPS syntax check for media/subtitle URLs without restrictive CDN host allowlists. */
export function isSafeHttpsMediaUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !isPrivateOrLoopbackHostname(url.hostname)
    );
  } catch {
    return false;
  }
}

export function isZdfProgressiveMp4(raw: string): boolean {
  if (!isSafeHttpsMediaUrl(raw)) return false;
  return /\.mp4$/i.test(new URL(raw).pathname);
}

/**
 * Derive the canonical ZDF/3sat progressive MP4 audio-edition stem by stripping only the
 * trailing bitrate/profile suffix (`_6660k_p37v17.mp4` vs `_6628k_p61v17.mp4`) while
 * keeping the full asset path and audio-channel pair (`_a1a2`, `_a3a4`, `_a5a6`) intact.
 */
export function zdfAudioEditionStem(raw: string): string | null {
  if (!isZdfProgressiveMp4(raw)) return null;
  const url = new URL(raw);
  const match = /^(.+?)_\d+k_p\d+v\d+\.mp4$/i.exec(url.pathname);
  if (!match) return null;
  const host = url.hostname.toLowerCase();
  const canonicalHost = ZDF_AKAMAI_MIRRORS.has(host) ? "zdf-akamai" : host;
  return `${canonicalHost}${match[1].toLowerCase()}`;
}

/**
 * Extract a plausible kbps bitrate token (32–1_000_000 kbps) from a ZDF/3sat progressive MP4
 * filename (`_808k_p11v17.mp4`, `_3328k_p36v17.mp4`, `_6628k_p61v17.mp4`).
 * Prefers the trailing `_<kbps>k_p<profile>v<ver>.mp4` suffix and falls back to the last valid
 * `_<kbps>k_` token via non-consuming lookahead so resolution tags like `_4k_` cannot shadow or
 * masquerade as bitrates and `kbps * 1000` stays safely within integer range.
 */
export function zdfFilenameBitrateKbps(raw: string): number | null {
  if (!isZdfProgressiveMp4(raw)) return null;
  const pathname = new URL(raw).pathname;
  const filename = pathname.slice(pathname.lastIndexOf("/") + 1);
  const parseValidKbps = (token: string | undefined): number | null => {
    if (!token) return null;
    const kbps = Number(token);
    return Number.isSafeInteger(kbps) && kbps >= 32 && kbps <= 1_000_000 ? kbps : null;
  };
  const profileMatch = /_(\d+)k_p\d+v\d+\.mp4$/i.exec(filename);
  const profileKbps = parseValidKbps(profileMatch?.[1]);
  if (profileKbps !== null) return profileKbps;
  const fallbackCandidates = [...filename.matchAll(/_(\d+)k(?=_)/gi)]
    .map((m) => parseValidKbps(m[1]))
    .filter((v): v is number => v !== null);
  return fallbackCandidates.at(-1) ?? null;
}

export function isZdfHlsUrl(raw: string): boolean {
  if (!isSafeHttpsMediaUrl(raw)) return false;
  return /\.m3u8$/i.test(new URL(raw).pathname);
}

/** Non-allowlist heuristic to recognize ZDF/3sat HLS stream URLs without pinning CDN hosts. */
export function hasZdfHlsHint(raw: string): boolean {
  if (!isZdfHlsUrl(raw)) return false;
  const url = new URL(raw);
  return /(?:^|[./_-])(?:zdf|3sat|zdfneo|zdfinfo|zdftivi)(?:[./_-]|$)/i.test(
    `${url.hostname}${url.pathname}`
  );
}
