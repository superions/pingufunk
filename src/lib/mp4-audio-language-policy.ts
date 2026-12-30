import { isPrivateOrLoopbackHostname } from "./ip-safety";

/**
 * Curated exact hostnames of public-service broadcasters whose progressive MP4
 * and HLS assets may be probed with bounded HTTPS Range/manifest requests.
 */
const ALLOWLISTED_BROADCASTER_HOSTS = new Set([
  // ZDF / 3sat / Phoenix / KiKA / Funk (ZDF CDN)
  "rodlzdf-a.akamaihd.net",
  "nrodlzdf-a.akamaihd.net",
  "downloadzdf-a.akamaihd.net",
  "kikapdl-a.akamaihd.net",
  "pmdonlinekika-a.akamaihd.net",
  "cdn.kika.de",
  "phoenix-a.akamaihd.net",
  "nrodlphoenix-a.akamaihd.net",
  "funk-a.akamaihd.net",
  "cdn.funk.net",
  // ARD & regional broadcasters (Das Erste, BR, NDR, WDR, SWR, MDR, RBB, HR, SR, RB, Tagesschau, Sportschau)
  "ctv-videos.daserste.de",
  "pdvideosdaserste-a.akamaihd.net",
  "daserste-a.akamaihd.net",
  "mcdn.daserste.de",
  "cdn.ardmediathek.de",
  "media.ardmediathek.de",
  "cdn-storage.br.de",
  "cdn-sotschi.br.de",
  "mediandr-a.akamaihd.net",
  "media.ndr.de",
  "wdrmedien-a.akamaihd.net",
  "wdradaptiv-vh.akamaihd.net",
  "pdodswr-a.akamaihd.net",
  "pdvideosswr-a.akamaihd.net",
  "odmdr-a.akamaihd.net",
  "rbbmediapmdp-a.akamaihd.net",
  "hr-a.akamaihd.net",
  "mediathekdownload.hr-online.de",
  "srmediathek-a.akamaihd.net",
  "streaming.sr-online.de",
  "rbbroadcasting-a.akamaihd.net",
  "rbprogressivedl-a.akamaihd.net",
  "media.tagesschau.de",
  "download.media.tagesschau.de",
  "media.sportschau.de",
  // Deutsche Welle
  "tvdownloaddw-a.akamaihd.net",
  "hlsvod.dw.com",
  "mp4vod.dw.com",
  "media.dw.com",
  "dwhlsondemand-vh.akamaihd.net",
  // ORF progressive & HLS CDNs
  "apasfiis.sf.apa.at",
  "apasfpd.sf.apa.at",
  "apasfpd.apa.at",
  "orf-vod.apasf.apa.at",
]);

/**
 * Strictly dot-anchored domain suffixes owned by public-service broadcasters
 * (prevents suffix spoofing like `*.ard-mcdn.de.evil.invalid`).
 */
const ALLOWLISTED_BROADCASTER_SUFFIXES = [
  ".ard-mcdn.de",
  ".cast.mdr.de",
  ".sf.apa.at",
  ".apasf.apa.at",
] as const;

function isAllowlistedBroadcasterHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (ALLOWLISTED_BROADCASTER_HOSTS.has(host)) return true;
  return ALLOWLISTED_BROADCASTER_SUFFIXES.some(
    (suffix) => host.endsWith(suffix) && host.length > suffix.length
  );
}

function isArteProgressiveMp4Path(url: URL): boolean {
  return !url.hash && /\/\d{6}-\d{3}-[A-Z]_/.test(url.pathname);
}

function parseSafeHttpsMediaUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      url.hash ||
      isPrivateOrLoopbackHostname(url.hostname)
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

/**
 * Only curated public-broadcaster progressive CDNs (plus ARTE progressive asset paths);
 * rejects arbitrary hosts, private/loopback addresses, non-HTTPS, ports, credentials, and fragments.
 */
export function isProbeableMp4(raw: string): boolean {
  const url = parseSafeHttpsMediaUrl(raw);
  if (!url) return false;
  return (
    (isAllowlistedBroadcasterHost(url.hostname) || isArteProgressiveMp4Path(url)) &&
    /\.mp4$/i.test(url.pathname)
  );
}

/**
 * Curated public-broadcaster HLS manifest allowlist for generic fallback enrichment.
 * Rejects arbitrary hosts, private/loopback addresses, non-HTTPS, ports, credentials, and fragments.
 */
export function isProbeableBroadcasterHls(raw: string): boolean {
  const url = parseSafeHttpsMediaUrl(raw);
  if (!url) return false;
  return isAllowlistedBroadcasterHost(url.hostname) && /\.m3u8$/i.test(url.pathname);
}
