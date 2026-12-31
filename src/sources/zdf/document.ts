import { fetchWithRetry, HttpRequestBudget } from "@/lib/fetch-retry";
import { readBoundedProviderJson, readBoundedProviderText } from "@/lib/bounded-provider-json";
import { sourceInstant } from "@/lib/content-dates";
import { parseZdfPtmdPayload } from "./ptmd";
import type { ZdfDocumentData } from "./types";
import { isAllowedZdfMetadataUrl, normalizeZdfWebsiteUrl, resolveSafeZdfMetadataUrl } from "./urls";

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_PTMD_BYTES = 1024 * 1024;
const MAX_WALK_NODES = 4_096;
const MAX_WALK_DEPTH = 16;
const MAX_REDIRECT_HOPS = 3;
const DEFAULT_ZDF_PLAYER_ID = "ngplayer_2_5";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

interface ExtractedPageHints {
  title: string | null;
  durationSeconds: number | null;
  availableFromSec: number | null;
  availableUntilSec: number | null;
  ptmdUrl: string | null;
  contentUrl: string | null;
  pageApiToken: string | null;
  canonicalId: string | null;
  geoblocked: boolean;
  fskBlocked: boolean;
  drmProtected: boolean;
  embeddedPtmd: unknown | null;
}

function emptyPageHints(): ExtractedPageHints {
  return {
    title: null,
    durationSeconds: null,
    availableFromSec: null,
    availableUntilSec: null,
    ptmdUrl: null,
    contentUrl: null,
    pageApiToken: null,
    canonicalId: null,
    geoblocked: false,
    fskBlocked: false,
    drmProtected: false,
    embeddedPtmd: null,
  };
}

/** Expand ZDF/3sat `{playerId}` PTMD template placeholders without permitting arbitrary placeholders. */
function expandZdfPtmdTemplate(raw: string): string | null {
  const expanded = raw
    .trim()
    .replaceAll("\\u007b", "{")
    .replaceAll("\\u007d", "}")
    .replace(/\{playerId\}|%7BplayerId%7D/gi, DEFAULT_ZDF_PLAYER_ID);
  if (/[{}]/.test(expanded)) return null;
  return expanded;
}

/** Parse ISO-8601 VideoObject duration (`PT1H23M45S`) into whole seconds. */
function parseIsoDurationSeconds(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(raw.trim());
  if (!match || (!match[1] && !match[2] && !match[3])) return null;
  const total =
    Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Math.round(Number(match[3] ?? 0));
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

function walkStructuredObject(root: unknown, websiteUrl: string, hints: ExtractedPageHints): void {
  let visited = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];

  while (stack.length > 0 && visited < MAX_WALK_NODES) {
    const current = stack.pop()!;
    if (!current.value || typeof current.value !== "object" || current.depth > MAX_WALK_DEPTH) {
      continue;
    }
    visited++;

    if (Array.isArray(current.value)) {
      for (let i = current.value.length - 1; i >= 0; i--) {
        stack.push({ value: current.value[i], depth: current.depth + 1 });
      }
      continue;
    }

    const record = current.value as Record<string, unknown>;

    if (!hints.embeddedPtmd && Array.isArray(record.priorityList)) {
      hints.embeddedPtmd = record;
    }

    if (record["@type"] === "VideoObject") {
      if (!hints.title && typeof record.name === "string" && record.name.trim()) {
        hints.title = record.name.trim();
      }
      if (hints.durationSeconds === null) {
        hints.durationSeconds = parseIsoDurationSeconds(record.duration);
      }
      if (hints.availableUntilSec === null) {
        hints.availableUntilSec = sourceInstant(record.expires);
      }
      if (hints.availableFromSec === null) {
        hints.availableFromSec = sourceInstant(record.uploadDate ?? record.datePublished);
      }
    }

    for (const key of [
      "ptmd",
      "ptmdUrl",
      "ptmdTemplate",
      "http://zdf.de/rels/streams/ptmd-template",
      "content",
      "mainVideoContent",
    ]) {
      const candidate = record[key];
      if (!hints.ptmdUrl && typeof candidate === "string" && /\/tmd\/2\//i.test(candidate)) {
        const expanded = expandZdfPtmdTemplate(candidate);
        const safe = expanded ? resolveSafeZdfMetadataUrl(expanded, websiteUrl) : null;
        if (safe) hints.ptmdUrl = safe;
      }
    }

    if (
      !hints.contentUrl &&
      typeof record.content === "string" &&
      /\/content\/documents\//i.test(record.content)
    ) {
      const safe = resolveSafeZdfMetadataUrl(record.content, websiteUrl);
      if (safe) hints.contentUrl = safe;
    }

    // Read a short-lived public page-embedded token ONLY if the fetched public HTML itself provides one.
    for (const key of ["apiToken", "playerToken"]) {
      const candidate = record[key];
      if (
        !hints.pageApiToken &&
        typeof candidate === "string" &&
        candidate.length >= 16 &&
        candidate.length <= 256 &&
        /^[A-Za-z0-9._-]+$/.test(candidate)
      ) {
        hints.pageApiToken = candidate;
      }
    }

    if (hints.availableUntilSec === null) {
      for (const key of ["endDate", "visibleTo", "availableTo", "airtimeEnd", "expires"]) {
        const instant = sourceInstant(record[key]);
        if (instant !== null) {
          hints.availableUntilSec = instant;
          break;
        }
      }
    }
    if (hints.availableFromSec === null) {
      for (const key of ["beginDate", "visibleFrom", "availableFrom", "airtimeBegin"]) {
        const instant = sourceInstant(record[key]);
        if (instant !== null) {
          hints.availableFromSec = instant;
          break;
        }
      }
    }
    if (!hints.canonicalId) {
      for (const key of ["externalId", "canonicalId", "documentId", "basename"]) {
        const val = record[key];
        if (typeof val === "string" && val.length >= 4 && val.length <= 128) {
          hints.canonicalId = val;
          break;
        }
      }
    }
    if (record.geoblocked === true) hints.geoblocked = true;
    if (record.blockedByFsk === true) hints.fskBlocked = true;
    if (record.drm === true) hints.drmProtected = true;

    for (const val of Object.values(record)) {
      if (val && typeof val === "object") {
        stack.push({ value: val, depth: current.depth + 1 });
      }
    }
  }
}

/** Extract structured metadata (JSON-LD, __NEXT_DATA__, __next_f, data-zdfplayer-jsb, PTMD/content URL) from public ZDF/3sat HTML. */
export function extractZdfPageDocument(
  html: string,
  websiteUrl: string,
  nowMs = Date.now()
): {
  document: ZdfDocumentData | null;
  ptmdUrl: string | null;
  contentUrl: string | null;
  pageApiToken: string | null;
} {
  const hints = emptyPageHints();

  const jsonLdPattern =
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let blockCount = 0;
  for (const match of html.matchAll(jsonLdPattern)) {
    if (++blockCount > 32) break;
    try {
      const parsed: unknown = JSON.parse(match[1].trim());
      walkStructuredObject(parsed, websiteUrl, hints);
    } catch {
      /* Ignore malformed JSON-LD blocks cleanly. */
    }
  }

  const nextDataMatch = /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(
    html
  );
  if (nextDataMatch) {
    try {
      const parsed: unknown = JSON.parse(nextDataMatch[1].trim());
      walkStructuredObject(parsed, websiteUrl, hints);
    } catch {
      /* Ignore malformed __NEXT_DATA__ payload cleanly. */
    }
  }

  const jsbMatch = /data-zdfplayer-jsb=(["'])([\s\S]*?)\1/i.exec(html);
  if (jsbMatch) {
    const decoded = jsbMatch[2]
      .replaceAll("&quot;", '"')
      .replaceAll("&#34;", '"')
      .replaceAll("&amp;", "&");
    try {
      const parsed: unknown = JSON.parse(decoded);
      walkStructuredObject(parsed, websiteUrl, hints);
    } catch {
      /* Ignore malformed jsb attribute cleanly. */
    }
  }

  // Require a quote/whitespace delimiter before a relative path so a path suffix inside
  // an untrusted foreign URL (`https://attacker.example/tmd/2/...`) is never re-anchored.
  // Supports Next.js App Router `self.__next_f` payloads embedding `{playerId}` PTMD templates and `apiToken`.
  if (!hints.ptmdUrl) {
    const ptmdInline =
      /(?:^|["'\s(])((?:https:\/\/api\.(?:zdf|3sat)\.de)?\/tmd\/2\/(?:ngplayer_[A-Za-z0-9._-]+|\{playerId\}|\\u007bplayerId\\u007d|[A-Za-z0-9._-]+)\/[A-Za-z0-9._/-]+)/i.exec(
        html
      );
    if (ptmdInline?.[1]) {
      const expanded = expandZdfPtmdTemplate(ptmdInline[1]);
      if (expanded) {
        hints.ptmdUrl = resolveSafeZdfMetadataUrl(expanded, websiteUrl);
      }
    }
  }
  if (!hints.pageApiToken) {
    const tokenInline =
      /(?:\\?"|')(?:apiToken|playerToken)(?:\\?"|')\s*:\s*(?:\\?"|')([A-Za-z0-9._-]{16,256})(?:\\?"|')/.exec(
        html
      );
    if (tokenInline?.[1]) {
      hints.pageApiToken = tokenInline[1];
    }
  }

  if (hints.embeddedPtmd) {
    const embedded = parseZdfPtmdPayload(hints.embeddedPtmd, websiteUrl, nowMs);
    if (embedded) {
      return {
        document: {
          ...embedded,
          title: embedded.title ?? hints.title,
          durationSeconds: embedded.durationSeconds ?? hints.durationSeconds,
          canonicalId: embedded.canonicalId ?? hints.canonicalId,
          availableFrom:
            embedded.availableFrom ??
            (hints.availableFromSec !== null ? new Date(hints.availableFromSec * 1000) : null),
          availableUntil:
            embedded.availableUntil ??
            (hints.availableUntilSec !== null ? new Date(hints.availableUntilSec * 1000) : null),
          geoblocked: embedded.geoblocked || hints.geoblocked,
          fskBlocked: embedded.fskBlocked || hints.fskBlocked,
          drmProtected: embedded.drmProtected || hints.drmProtected,
          ptmdUrl: hints.ptmdUrl,
        },
        ptmdUrl: hints.ptmdUrl,
        contentUrl: hints.contentUrl,
        pageApiToken: hints.pageApiToken,
      };
    }
  }

  const hasAnyPageMetadata =
    hints.availableUntilSec !== null ||
    hints.availableFromSec !== null ||
    hints.ptmdUrl !== null ||
    hints.geoblocked ||
    hints.fskBlocked ||
    hints.drmProtected ||
    hints.title !== null;

  if (!hasAnyPageMetadata) {
    return {
      document: null,
      ptmdUrl: null,
      contentUrl: hints.contentUrl,
      pageApiToken: hints.pageApiToken,
    };
  }

  const nowSec = nowMs / 1000;
  const expired = hints.availableUntilSec !== null && hints.availableUntilSec < nowSec;
  return {
    document: {
      canonicalId: hints.canonicalId,
      websiteUrl,
      title: hints.title,
      durationSeconds: hints.durationSeconds,
      availableFrom:
        hints.availableFromSec !== null ? new Date(hints.availableFromSec * 1000) : null,
      availableUntil:
        hints.availableUntilSec !== null ? new Date(hints.availableUntilSec * 1000) : null,
      geoblocked: hints.geoblocked,
      fskBlocked: hints.fskBlocked,
      drmProtected: hints.drmProtected,
      expired,
      ptmdUrl: hints.ptmdUrl,
      originalLanguage: null,
      renditions: [],
      subtitleTracks: [],
      audioTracks: [],
      availability: { state: "unknown" },
    },
    ptmdUrl: hints.ptmdUrl,
    contentUrl: hints.contentUrl,
    pageApiToken: hints.pageApiToken,
  };
}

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
