import { readBoundedProviderJson, readBoundedProviderText } from "@/lib/bounded-provider-json";
import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { emptyPageHints, extractZdfPageDocument, walkStructuredObject } from "./document-extract";
import { parseZdfPtmdPayload } from "./ptmd";
import type { ZdfDocumentData } from "./types";
import { isAllowedZdfMetadataUrl, normalizeZdfWebsiteUrl, resolveSafeZdfMetadataUrl } from "./urls";

export { extractZdfPageDocument } from "./document-extract";

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_PTMD_BYTES = 1024 * 1024;
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch an allowlisted ZDF/3sat metadata URL, following up to 3 redirects ONLY when every
 * redirect target remains inside `ALLOWED_ZDF_METADATA_HOSTS` (e.g. ZDF `/video/...` -> `/filme/...` 308).
 */
async function fetchZdfMetadataResponse(
  initialUrl: string,
  headers: Record<string, string>,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = initialUrl;
  const initialHost = new URL(initialUrl).hostname.toLowerCase();
  const visited = new Set<string>([currentUrl]);

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    if (!isAllowedZdfMetadataUrl(currentUrl)) {
      throw new Error("ZDF/3sat URL rejected by metadata allowlist");
    }
    const activeHost = new URL(currentUrl).hostname.toLowerCase();
    const requestHeaders =
      activeHost === initialHost
        ? headers
        : Object.fromEntries(
            Object.entries(headers).filter(([key]) => key.toLowerCase() !== "api-auth")
          );
    const response = await fetchWithRetry(
      currentUrl,
      { headers: requestHeaders, ...(signal ? { signal } : {}) },
      { requestBudget: budget, maxRetries: 0, redirect: "manual" }
    );
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, finalUrl: currentUrl };
    }
    const location = response.headers.get("location");
    void response.body?.cancel().catch(() => {});
    if (!location) {
      throw new Error(`ZDF/3sat redirect HTTP ${response.status} missing Location header`);
    }
    const nextUrl = resolveSafeZdfMetadataUrl(location, currentUrl);
    if (!nextUrl || visited.has(nextUrl)) {
      throw new Error("ZDF/3sat redirect blocked by metadata allowlist");
    }
    visited.add(nextUrl);
    currentUrl = nextUrl;
  }

  throw new Error("ZDF/3sat redirect limit exceeded");
}

/**
 * Fetch and parse ZDF/3sat page metadata and optional content/PTMD v2 player metadata.
 * Enforces strict SSRF host boundaries on every hop, byte caps, and AbortSignal cancellation.
 */
export async function fetchZdfDocument(
  websiteUrl: string,
  budget: HttpRequestBudget,
  signal?: AbortSignal
): Promise<ZdfDocumentData | null> {
  const normalized = normalizeZdfWebsiteUrl(websiteUrl);
  if (!normalized || !isAllowedZdfMetadataUrl(normalized.url)) return null;

  const { response: pageResponse, finalUrl } = await fetchZdfMetadataResponse(
    normalized.url,
    { Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1" },
    budget,
    signal
  );
  if (pageResponse.status === 404 || pageResponse.status === 410) {
    void pageResponse.body?.cancel().catch(() => {});
    return null;
  }
  if (!pageResponse.ok) {
    void pageResponse.body?.cancel().catch(() => {});
    throw new Error(`ZDF/3sat page returned HTTP ${pageResponse.status}`);
  }

  const html = await readBoundedProviderText(
    pageResponse,
    budget.deadlineAt,
    MAX_HTML_BYTES,
    signal
  );
  const extracted = extractZdfPageDocument(html, finalUrl);
  let doc = extracted.document;
  let ptmdUrl = extracted.ptmdUrl;
  let pageApiToken = extracted.pageApiToken;

  // Classic 3sat pages embed a content document URL in `data-zdfplayer-jsb` whose JSON
  // exposes `http://zdf.de/rels/streams/ptmd-template` and rights timestamps.
  if (
    !ptmdUrl &&
    extracted.contentUrl &&
    isAllowedZdfMetadataUrl(extracted.contentUrl) &&
    (!doc || doc.renditions.length === 0)
  ) {
    const contentHeaders: Record<string, string> = { Accept: "application/json" };
    if (pageApiToken) {
      contentHeaders["Api-Auth"] = `Bearer ${pageApiToken}`;
    }
    const { response: contentResponse, finalUrl: contentFinalUrl } = await fetchZdfMetadataResponse(
      extracted.contentUrl,
      contentHeaders,
      budget,
      signal
    );
    if (contentResponse.ok) {
      const contentJson = await readBoundedProviderJson(
        contentResponse,
        budget.deadlineAt,
        MAX_PTMD_BYTES,
        signal
      );
      const contentHints = emptyPageHints();
      walkStructuredObject(contentJson, contentFinalUrl, contentHints);
      if (contentHints.ptmdUrl) ptmdUrl = contentHints.ptmdUrl;
      if (!pageApiToken && contentHints.pageApiToken) pageApiToken = contentHints.pageApiToken;
      if (
        contentHints.availableFromSec !== null ||
        contentHints.availableUntilSec !== null ||
        contentHints.geoblocked ||
        contentHints.fskBlocked ||
        contentHints.drmProtected ||
        contentHints.title !== null ||
        contentHints.canonicalId !== null
      ) {
        const nowSec = Date.now() / 1000;
        const availableFrom =
          doc?.availableFrom ??
          (contentHints.availableFromSec !== null
            ? new Date(contentHints.availableFromSec * 1000)
            : null);
        const availableUntil =
          doc?.availableUntil ??
          (contentHints.availableUntilSec !== null
            ? new Date(contentHints.availableUntilSec * 1000)
            : null);
        const expired =
          (doc?.expired ?? false) ||
          (contentHints.availableUntilSec !== null && contentHints.availableUntilSec < nowSec);
        doc = {
          canonicalId: doc?.canonicalId ?? contentHints.canonicalId ?? normalized.canonicalId,
          websiteUrl: finalUrl,
          title: doc?.title ?? contentHints.title,
          durationSeconds: doc?.durationSeconds ?? contentHints.durationSeconds,
          availableFrom,
          availableUntil,
          geoblocked: (doc?.geoblocked ?? false) || contentHints.geoblocked,
          fskBlocked: (doc?.fskBlocked ?? false) || contentHints.fskBlocked,
          drmProtected: (doc?.drmProtected ?? false) || contentHints.drmProtected,
          expired,
          ptmdUrl: ptmdUrl ?? doc?.ptmdUrl ?? null,
          originalLanguage: doc?.originalLanguage ?? null,
          renditions: doc?.renditions ?? [],
          subtitleTracks: doc?.subtitleTracks ?? [],
          audioTracks: doc?.audioTracks ?? [],
          availability: doc?.availability ?? { state: "unknown" },
        };
      }
    } else {
      void contentResponse.body?.cancel().catch(() => {});
    }
  }

  if (ptmdUrl && isAllowedZdfMetadataUrl(ptmdUrl) && (!doc || doc.renditions.length === 0)) {
    const ptmdHeaders: Record<string, string> = { Accept: "application/json" };
    if (pageApiToken) {
      ptmdHeaders["Api-Auth"] = `Bearer ${pageApiToken}`;
    }
    const { response: ptmdResponse } = await fetchZdfMetadataResponse(
      ptmdUrl,
      ptmdHeaders,
      budget,
      signal
    );
    if (ptmdResponse.ok) {
      const json = await readBoundedProviderJson(
        ptmdResponse,
        budget.deadlineAt,
        MAX_PTMD_BYTES,
        signal
      );
      const ptmdDoc = parseZdfPtmdPayload(json, finalUrl);
      if (ptmdDoc) {
        doc = {
          ...ptmdDoc,
          canonicalId: ptmdDoc.canonicalId ?? doc?.canonicalId ?? normalized.canonicalId,
          title: ptmdDoc.title ?? doc?.title ?? null,
          durationSeconds: ptmdDoc.durationSeconds ?? doc?.durationSeconds ?? null,
          availableFrom: ptmdDoc.availableFrom ?? doc?.availableFrom ?? null,
          availableUntil: ptmdDoc.availableUntil ?? doc?.availableUntil ?? null,
          geoblocked: ptmdDoc.geoblocked || (doc?.geoblocked ?? false),
          fskBlocked: ptmdDoc.fskBlocked || (doc?.fskBlocked ?? false),
          drmProtected: ptmdDoc.drmProtected || (doc?.drmProtected ?? false),
          expired: ptmdDoc.expired || (doc?.expired ?? false),
          ptmdUrl,
        };
      }
    } else {
      void ptmdResponse.body?.cancel().catch(() => {});
    }
  }

  return doc;
}
