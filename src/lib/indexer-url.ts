import { AsyncLocalStorage } from "node:async_hooks";
import { getPublicUrl } from "./env";

const indexerUrls = new AsyncLocalStorage<string>();
const indexerApiKeys = new AsyncLocalStorage<string | undefined>();
const releaseSigningKeys = new AsyncLocalStorage<Buffer>();

const OWN_NZB_RELATIVE_PATHS = new Set([
  "api/newznab",
  "api/newznab/api",
  "api/newznab/fake_nzb_download",
]);

/** Explicit public URL wins; untrusted forwarding headers never select link hosts. */
export function withIndexerUrl<T>(requestUrl: string, operation: () => T): T {
  const configured = getPublicUrl({ strict: true });
  if (configured) {
    return indexerUrls.run(configured.baseHref, operation);
  }
  let base: URL;
  try {
    base = new URL(new URL(requestUrl).origin);
  } catch {
    throw new Error("Invalid public indexer URL");
  }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password)
    throw new Error("Invalid public indexer URL");
  base.pathname = base.pathname.replace(/\/+$/, "") + "/";
  return indexerUrls.run(base.href, operation);
}

/**
 * Request-local query API key context used solely during RSS XML serialization.
 * Never store keys inside cached RSS snapshots, logs or diagnostics.
 */
export function withIndexerApiKey<T>(apiKey: string | undefined, operation: () => T): T {
  return indexerApiKeys.run(apiKey, operation);
}

/**
 * Request-local HMAC signing key context used solely during synchronous RSS enclosure
 * serialization so cached RSS snapshots never freeze a stale signing key.
 */
export function withReleaseSigningKey<T>(key: Buffer, operation: () => T): T {
  return releaseSigningKeys.run(key, operation);
}

export function getReleaseSigningKeyFromContext(): Buffer | undefined {
  return releaseSigningKeys.getStore();
}

export function getIndexerBaseUrl(): string | undefined {
  return indexerUrls.getStore();
}

export function indexerDownloadUrl(relativePath: string): string {
  const base = getIndexerBaseUrl();
  return base ? new URL(relativePath.replace(/^\//, ""), base).href : relativePath;
}

/**
 * Append the current request's authenticated query `apikey` strictly to Pingufunk's own NZB
 * download routes on the active indexer origin/subpath. Foreign URLs (e.g. `example.invalid`)
 * are returned untouched so credentials can never leak off-origin.
 */
export function appendIndexerApiKey(url: string): string {
  const apiKey = indexerApiKeys.getStore();
  if (!apiKey) return url;

  const baseHref = getIndexerBaseUrl();
  if (baseHref) {
    let base: URL;
    let target: URL;
    try {
      base = new URL(baseHref);
      target = new URL(url);
    } catch {
      return url;
    }
    if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) {
      return url;
    }
    const relativePath = target.pathname.slice(base.pathname.length).replace(/\/+$/, "");
    if (!OWN_NZB_RELATIVE_PATHS.has(relativePath)) {
      return url;
    }
    target.searchParams.set("apikey", apiKey);
    return target.href;
  }

  // Direct unit-call fallback without `withIndexerUrl`: strictly own relative `/api/newznab...` paths.
  if (!url.startsWith("/") || url.startsWith("//")) return url;
  try {
    const parsed = new URL(url, "http://pingufunk.local");
    const relativePath = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!OWN_NZB_RELATIVE_PATHS.has(relativePath)) {
      return url;
    }
    parsed.searchParams.set("apikey", apiKey);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}
