import net from "node:net";
import { safeFetch } from "@/lib/http-transport";
import {
  BlockedTargetError,
  isPrivateOrLoopbackIp,
  normalizeTargetHostname,
} from "@/lib/ip-safety";

const MAX_REDIRECTS = 3;

function assertPublicHttpsFilmlisteUrl(rawUrl: string): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:") {
    throw new Error(`Blocked non-HTTPS Filmliste URL (${url.protocol})`);
  }
  if (url.username || url.password) {
    throw new Error("Blocked Filmliste URL with embedded credentials");
  }
  const hostname = normalizeTargetHostname(url.hostname);
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("Blocked loopback Filmliste host");
  }
  if (net.isIP(hostname) && isPrivateOrLoopbackIp(hostname)) {
    throw new Error("Blocked private/loopback Filmliste IP");
  }
  return url;
}

/**
 * SSRF-safe HTTPS fetch for Filmliste distribution mirrors.
 * Follows at most 3 HTTPS 301/302/303/307/308 redirects to validated public hosts,
 * blocking HTTP downgrades and loopback/private IP targets with pinned DNS resolution.
 */
export async function fetchWithSafeRedirects(
  initialUrl: string,
  headers: Record<string, string>,
  options: {
    fetchImpl?: typeof globalThis.fetch;
    lookupHost?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
    signal?: AbortSignal;
    maxRedirects?: number;
  } = {}
): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;

  let currentUrl = assertPublicHttpsFilmlisteUrl(initialUrl).href;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    let response: Response;
    try {
      response = await safeFetch(
        currentUrl,
        {
          method: "GET",
          headers,
          redirect: "manual",
          ...(options.signal ? { signal: options.signal } : {}),
        },
        {
          networkPolicy: "public",
          lookupHost: options.lookupHost,
          fetchImpl: options.fetchImpl,
        }
      );
    } catch (error) {
      if (error instanceof BlockedTargetError) {
        throw new Error(
          `Blocked private/loopback Filmliste target (${new URL(currentUrl).hostname})`,
          { cause: error }
        );
      }
      throw error;
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      if (hop >= maxRedirects) {
        throw new Error(`Exceeded maximum HTTPS redirects (${maxRedirects})`);
      }
      const location = response.headers.get("location");
      if (!location) {
        throw new Error(`Redirect response ${response.status} missing Location header`);
      }
      const nextUrl = new URL(location, currentUrl);
      currentUrl = assertPublicHttpsFilmlisteUrl(nextUrl.href).href;
      continue;
    }
    return response;
  }
  throw new Error("Redirect resolution failed");
}

export async function* boundedResponseStream(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): AsyncGenerator<Uint8Array> {
  if (!response.body) {
    throw new Error("Empty Filmliste response body");
  }
  const reader = response.body.getReader();
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new Error("Catalogue ingest aborted");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Compressed Filmliste exceeded limit (${maxBytes} bytes)`);
      }
      yield value;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}
