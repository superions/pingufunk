import { credentialOverride } from "./credential-settings";
import { productSettingsContext } from "./product-settings-context";
import { getCredentialSetting } from "./settings";
import { parseProxyUrl } from "./proxy-fetch";

export type ProxyScope = "default" | "orf" | "srf" | "youtube";

/** Map a known source module ID to its dedicated proxy scope (`undefined` falls back to URL inference). */
export function proxyScopeForSourceModule(
  sourceModule: string | null | undefined
): ProxyScope | undefined {
  if (sourceModule === "orf" || sourceModule === "srf" || sourceModule === "youtube") {
    return sourceModule;
  }
  return undefined;
}

/** Infer per-broadcaster proxy scope from a target URL without routing unrelated local services. */
export function inferProxyScopeForUrl(rawUrl: string): ProxyScope {
  const trimmed = rawUrl.trim();
  if (/^srgssr:/i.test(trimmed)) return "srf";
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    const isAkamaiCdn = host.endsWith(".akamaihd.net") || host.endsWith(".akamaized.net");
    if (
      host === "orf.at" ||
      host.endsWith(".orf.at") ||
      host.endsWith(".apa.at") ||
      host.endsWith(".apa.net") ||
      host === "ors-cds.at" ||
      host.endsWith(".ors-cds.at") ||
      (isAkamaiCdn && /(?:^|[.-])orf(?:vod|on|[-.]|$)/.test(host))
    ) {
      return "orf";
    }
    if (
      host === "srf.ch" ||
      host.endsWith(".srf.ch") ||
      host === "srgssr.ch" ||
      host.endsWith(".srgssr.ch") ||
      host === "rts.ch" ||
      host.endsWith(".rts.ch") ||
      host === "rsi.ch" ||
      host.endsWith(".rsi.ch") ||
      host === "rtr.ch" ||
      host.endsWith(".rtr.ch") ||
      (isAkamaiCdn &&
        (/^srfvod/i.test(host) ||
          /(?:^|[.-])(?:srf|rts|rsi|rtr|srgssr|srg-ssr)(?:[.-]|$)/.test(host) ||
          /\/(?:srf|rts|rsi|rtr|srgssr)\//.test(pathname)))
    ) {
      return "srf";
    }
    if (
      host === "youtube.com" ||
      host.endsWith(".youtube.com") ||
      host === "youtu.be" ||
      host.endsWith(".googlevideo.com")
    ) {
      return "youtube";
    }
  } catch {
    /* Non-URL inputs stay on default scope. */
  }
  return "default";
}

/**
 * Resolve the active streaming proxy URL for a given scope (`orf`, `srf`, `youtube`, or `default`).
 * Per-broadcaster overrides (`PINGUFUNK_PROXY_ORF_URL`, `PINGUFUNK_PROXY_SRF_URL`) take precedence
 * over the shared `PINGUFUNK_STREAMING_PROXY_URL` fallback. Validates syntax and registers secrets.
 */
export async function resolveStreamingProxyUrl(
  scope?: ProxyScope,
  targetUrl?: string
): Promise<string | null> {
  const effectiveScope = scope ?? (targetUrl ? inferProxyScopeForUrl(targetUrl) : "default");

  const candidates: Array<"download.proxyUrl.orf" | "download.proxyUrl.srf" | "download.proxyUrl"> =
    effectiveScope === "orf"
      ? ["download.proxyUrl.orf", "download.proxyUrl"]
      : effectiveScope === "srf"
        ? ["download.proxyUrl.srf", "download.proxyUrl"]
        : ["download.proxyUrl"];

  for (const key of candidates) {
    // 1. Always resolve server env / `*_FILE` credentials first; misconfiguration throws fail-closed.
    const external = await credentialOverride(key);
    if (external.configured) {
      if (!external.value?.trim()) {
        throw new Error("Unsupported proxy configuration");
      }
      return parseProxyUrl(external.value).href;
    }
    // 2. Per-broadcaster overrides (`download.proxyUrl.orf` / `.srf`) are server-env-only
    // and never existed in legacy DB storage. Only `download.proxyUrl` checks legacy DB fallback,
    // skipping Prisma in DB-less contexts (e.g. offline CLI canary runs).
    if (key !== "download.proxyUrl") continue;
    if (productSettingsContext.getStore()) continue;
    if (typeof getCredentialSetting !== "function") continue;
    const raw = await getCredentialSetting(key);
    if (raw?.trim()) {
      return parseProxyUrl(raw).href;
    }
  }
  return null;
}

/**
 * Build child-process proxy configuration for `yt-dlp`:
 * - Unauthenticated proxy URLs pass via `--proxy <url>`.
 * - Authenticated proxy URLs (`user:pass@`) NEVER enter `argv` (`/proc/<pid>/cmdline`);
 *   they pass solely via child process environment variables (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`).
 */
export function buildYtdlpProxySpawn(proxyUrl: string | null): {
  args: string[];
  env: Record<string, string>;
} {
  if (!proxyUrl?.trim()) return { args: [], env: {} };
  const parsed = parseProxyUrl(proxyUrl);
  if (parsed.hasCredentials) {
    return {
      args: [],
      env: {
        HTTP_PROXY: parsed.href,
        HTTPS_PROXY: parsed.href,
        ALL_PROXY: parsed.href,
      },
    };
  }
  return { args: ["--proxy", parsed.href], env: {} };
}
