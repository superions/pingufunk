/** Shared with the settings form; strictly Node-free (no `node:net`/`node:dns` imports). */

function parseIpv4Octets(raw: string): number[] | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

function expandIpv6HextetsPure(raw: string): number[] | null {
  const withoutZone = raw.toLowerCase().split("%")[0];
  if (!withoutZone || !withoutZone.includes(":")) return null;
  let work = withoutZone;
  const lastColon = work.lastIndexOf(":");
  if (lastColon !== -1 && work.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(work.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const full = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  const hextets: number[] = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(parseInt(part, 16));
  }
  return hextets;
}

/**
 * Pure-JS check for IPv4/IPv6 link-local cloud-metadata IP literals
 * (`169.254.0.0/16`, `fe80::/10`, plus IPv4-mapped `::ffff:169.254.0.0/112`
 * and NAT64 `64:ff9b::169.254.0.0/112`). Safe for client bundles.
 */
export function isLinkLocalMetadataLiteral(rawHostname: string): boolean {
  const host = rawHostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!host) return false;
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    return ipv4[0] === 169 && ipv4[1] === 254;
  }
  const h = expandIpv6HextetsPure(host);
  if (!h) return false;
  const isV4Mapped =
    h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
  const isNat64 =
    h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  if (isV4Mapped || isNat64) {
    return ((h[6] >> 8) & 0xff) === 169 && (h[6] & 0xff) === 254;
  }
  return (h[0] & 0xffc0) === 0xfe80;
}

export function parseArrBaseUrl(value: string): URL {
  if (value.length > 4096 || /[\u0000-\u0020\u007f]/.test(value)) {
    throw new Error("Invalid metadata base URL");
  }
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    isLinkLocalMetadataLiteral(url.hostname)
  )
    throw new Error("Invalid metadata base URL");
  return url;
}
