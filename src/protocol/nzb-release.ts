import { createHmac, timingSafeEqual } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { PRODUCT_NAME } from "@/lib/brand";
import { PingufunkError } from "@/lib/errors";
import { indexerDownloadUrl } from "@/lib/indexer-url";
import { isSafeDownloadUrl } from "@/lib/ip-safety";
import { JobSpecError, parseJobSpec, serializeJobSpec, type JobSpec } from "@/lib/job-spec";
import { decodeXmlEntities, escapeXml } from "@/lib/xml";

/** Optional Newznab `t=details` metadata preserved compactly in signed v2 release tokens. */
export interface NzbReleaseDetails {
  guid?: string;
  pubDate?: string;
  comments?: string;
  tvdbId?: number;
  tmdbId?: number;
  imdbId?: string;
  season?: string;
  episode?: string;
  resolution?: string;
  video?: string;
  audio?: string;
}

/** Release identity shared by Newznab producers, NZB parsing, and the queue. */
export interface NzbRelease {
  title: string;
  url: string;
  /** Absence is reserved for saved legacy NZBs; current producers emit flat job_spec_v1. */
  mediaExpectations?: JobSpec;
  /** Optional NZB 1.1 metadata (`<meta type="category">`). */
  category?: string;
  /** Optional NZB 1.1 metadata (`<meta type="language">`). */
  language?: string;
  /** Optional positive release byte size preserved in compact `t=get`/`t=details` tokens. */
  sizeBytes?: number;
  /** Optional Newznab `t=details` metadata (dropped automatically if a token nears 2048 chars). */
  details?: NzbReleaseDetails;
}

const EXPECTATIONS_META_TYPE = "pingufunk-media-expectations";
const SIZE_META_TYPE = "pingufunk-size";
const RELEASE_TOKEN_VERSION = "v2";
export const MAX_RELEASE_TOKEN_LENGTH = 2_048;
const MAX_RELEASE_TOKEN_DECOMPRESSED_BYTES = 8_192;

export class ReleaseTokenError extends PingufunkError {
  constructor(message = "Release token exceeds maximum length") {
    super(message, {
      code: "RELEASE_TOKEN_ERROR",
      httpStatus: 400,
      safeMessage: message,
    });
  }
}

// Extract filename and URL from NZB content
const FILE_NAME_REGEX = /filename="([^"]+)\.nzb"/;
// New NZBs use Base64 comments so URLs containing "--" remain valid XML.
// Accept raw URL comments too, for NZBs saved before the format changed.
const COMMENT_REGEX = /<!--([\s\S]*?)-->/g;

function readMetaTag(content: string, type: string): string | undefined {
  const match = content.match(
    new RegExp(`<meta\\s+type=["']${type}["'][^>]*>([^<]*)<\\/meta\\s*>`, "i")
  );
  const raw = match?.[1]?.trim();
  return raw ? decodeXmlEntities(raw) : undefined;
}

export function parseNzbContent(nzbContent: string): NzbRelease | null {
  let mediaExpectations: NzbRelease["mediaExpectations"];
  try {
    // Validate the versioned declaration before any legacy URL/title recovery.
    mediaExpectations = readNzbMediaExpectations(nzbContent);
  } catch {
    return null;
  }
  const filenameMatch = nzbContent.match(FILE_NAME_REGEX);
  const metadataTitle = readMetaTag(nzbContent, "title");
  const metadataCategory = readMetaTag(nzbContent, "category");
  const metadataLanguage = readMetaTag(nzbContent, "language");
  const metadataSizeRaw = readMetaTag(nzbContent, SIZE_META_TYPE);
  let sizeBytes: number | undefined;
  if (metadataSizeRaw && /^\d{1,16}$/.test(metadataSizeRaw)) {
    const parsedSize = Number(metadataSizeRaw);
    if (Number.isSafeInteger(parsedSize) && parsedSize > 0) sizeBytes = parsedSize;
  }
  if (sizeBytes === undefined) {
    let segmentSum = 0;
    for (const segMatch of nzbContent.matchAll(/<segment\b[^>]*\bbytes=["'](\d{1,16})["']/gi)) {
      const segBytes = Number(segMatch[1]);
      if (Number.isSafeInteger(segBytes) && segBytes > 0) segmentSum += segBytes;
    }
    // Ignore the historical 1024-byte synthetic dummy segment when no real size was encoded.
    if (Number.isSafeInteger(segmentSum) && segmentSum > 1024) {
      sizeBytes = segmentSum;
    }
  }
  let title: string | null = null;
  let url: string | null = null;

  for (const match of nzbContent.matchAll(COMMENT_REGEX)) {
    const comment = match[1].trim();
    if (/^https?:\/\/\S+$/.test(comment)) {
      url ??= comment;
      continue;
    }

    const decoded = decodeBase64Utf8(comment);
    if (decoded === null) {
      continue;
    }
    if (/^https?:\/\/\S+$/.test(decoded)) {
      url ??= decoded;
    } else if (decoded.trim() && title === null) {
      title = decoded;
    }
  }

  // Older generators stored the release name in metadata or a filename subject.
  title ??= metadataTitle ?? filenameMatch?.[1] ?? null;
  if (!url || !isSafeDownloadUrl(url) || !title?.trim()) {
    return null;
  }

  return {
    title,
    url,
    ...(mediaExpectations === undefined ? {} : { mediaExpectations }),
    ...(metadataCategory ? { category: metadataCategory } : {}),
    ...(metadataLanguage ? { language: metadataLanguage } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

function decodeMediaExpectations(value: string): JobSpec {
  if (value.length > 5500) throw new JobSpecError();
  const decoded = decodeBase64Utf8(value);
  if (decoded === null) throw new JobSpecError();
  return parseJobSpec(decoded);
}

/** A declared but malformed/duplicate marker must never downgrade to legacy. */
function readNzbMediaExpectations(content: string): JobSpec | undefined {
  const declarations = content.match(/<meta\b[^<>]*pingufunk-media-expectations/gi) ?? [];
  if (declarations.length === 0) return undefined;
  if (declarations.length !== 1) throw new JobSpecError();
  const marker = content.match(
    /<meta\s+type=(["'])pingufunk-media-expectations\1\s*>([^<]*)<\/meta\s*>/i
  );
  if (!marker) {
    throw new JobSpecError();
  }
  return decodeMediaExpectations(marker[2].trim());
}

function decodeBase64Utf8(value: string): string | null {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return null;
  }

  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    return null;
  }

  const decoded = bytes.toString("utf-8");
  return Buffer.from(decoded, "utf-8").equals(bytes) ? decoded : null;
}

function normalizeSigningKey(signingKey: Buffer | string): Buffer {
  const key = Buffer.isBuffer(signingKey) ? signingKey : Buffer.from(signingKey, "utf8");
  if (key.length === 0) {
    throw new ReleaseTokenError("Missing release token signing key");
  }
  return key;
}

function signEncodedPayload(encodedPayload: string, key: Buffer): string {
  const sig = createHmac("sha256", key)
    .update(`${RELEASE_TOKEN_VERSION}.${encodedPayload}`)
    .digest("base64url");
  return `${RELEASE_TOKEN_VERSION}.${encodedPayload}.${sig}`;
}

function buildTokenPayload(
  release: NzbRelease,
  includeOptionalMetadata: boolean
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    t: release.title,
    u: release.url,
  };
  if (release.mediaExpectations !== undefined) {
    payload.s = JSON.parse(serializeJobSpec(release.mediaExpectations));
  }
  if (includeOptionalMetadata) {
    if (release.category) payload.c = release.category;
    if (release.language) payload.l = release.language;
    if (release.details) {
      const d: Record<string, unknown> = {};
      if (release.details.guid) d.g = release.details.guid;
      if (release.details.pubDate) d.p = release.details.pubDate;
      if (release.details.comments) d.cm = release.details.comments;
      if (release.details.tvdbId) d.tv = release.details.tvdbId;
      if (release.details.tmdbId) d.tm = release.details.tmdbId;
      if (release.details.imdbId) d.im = release.details.imdbId;
      if (release.details.season) d.se = release.details.season;
      if (release.details.episode) d.ep = release.details.episode;
      if (release.details.resolution) d.r = release.details.resolution;
      if (release.details.video) d.v = release.details.video;
      if (release.details.audio) d.a = release.details.audio;
      if (Object.keys(d).length > 0) payload.d = d;
    }
  }
  if (
    typeof release.sizeBytes === "number" &&
    Number.isSafeInteger(release.sizeBytes) &&
    release.sizeBytes > 0
  ) {
    payload.sz = release.sizeBytes;
  }
  return payload;
}

/**
 * Stateless HMAC-SHA256 signed compact release token (`v2.<deflateRaw>.<sig>`) for
 * `/api/newznab?t=get&id=...`.
 * Pure & synchronous (zero DB imports): callers inject the resolved signing key.
 * Enforces `<= MAX_RELEASE_TOKEN_LENGTH (2048)` — strips only optional non-identity
 * metadata (`category`/`language`) on overflow, never truncates `url` or `mediaExpectations`,
 * and fails deterministically with `ReleaseTokenError` if the identity payload still exceeds 2048.
 */
export function encodeReleaseToken(release: NzbRelease, signingKey: Buffer | string): string {
  const key = normalizeSigningKey(signingKey);

  const encodeWithMetadata = (includeOptional: boolean): string => {
    const payload = buildTokenPayload(release, includeOptional);
    const compressed = deflateRawSync(Buffer.from(JSON.stringify(payload), "utf8"), { level: 9 });
    return signEncodedPayload(compressed.toString("base64url"), key);
  };

  const fullToken = encodeWithMetadata(true);
  if (fullToken.length <= MAX_RELEASE_TOKEN_LENGTH) {
    return fullToken;
  }

  if (release.category || release.language || release.details) {
    const trimmedToken = encodeWithMetadata(false);
    if (trimmedToken.length <= MAX_RELEASE_TOKEN_LENGTH) {
      return trimmedToken;
    }
  }

  throw new ReleaseTokenError("Release token exceeds maximum length");
}

function isCleanControlFree(value: string): boolean {
  return !/[\u0000-\u001f\u007f]/.test(value);
}

function isValidHttpReleaseUrl(value: string): boolean {
  return isSafeDownloadUrl(value);
}

/**
 * Bounded stateless HMAC-SHA256 verifier and decoder protecting against forged tokens,
 * deflate bombs (`maxOutputLength: 8192`), and oversized tokens (`<= 2048` chars).
 * Verifies the HMAC signature in constant time BEFORE inflating payload bytes.
 */
export function decodeReleaseToken(token: string, signingKey: Buffer | string): NzbRelease | null {
  if (!token || token.length > MAX_RELEASE_TOKEN_LENGTH) {
    return null;
  }
  let key: Buffer;
  try {
    key = normalizeSigningKey(signingKey);
  } catch {
    return null;
  }

  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [version, encodedPayload, providedSig] = parts;
  if (
    version !== RELEASE_TOKEN_VERSION ||
    !encodedPayload ||
    !/^[A-Za-z0-9_-]+$/.test(encodedPayload) ||
    !/^[A-Za-z0-9_-]{43}$/.test(providedSig)
  ) {
    return null;
  }

  const expectedSig = createHmac("sha256", key)
    .update(`${RELEASE_TOKEN_VERSION}.${encodedPayload}`)
    .digest("base64url");
  const providedBytes = Buffer.from(providedSig, "utf8");
  const expectedBytes = Buffer.from(expectedSig, "utf8");
  if (
    providedBytes.length !== expectedBytes.length ||
    !timingSafeEqual(providedBytes, expectedBytes)
  ) {
    return null;
  }

  let inflated: Buffer;
  try {
    inflated = inflateRawSync(Buffer.from(encodedPayload, "base64url"), {
      maxOutputLength: MAX_RELEASE_TOKEN_DECOMPRESSED_BYTES,
    });
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(inflated.toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const title = typeof record.t === "string" ? record.t : "";
  const url = typeof record.u === "string" ? record.u : "";
  if (!title.trim() || !isCleanControlFree(title) || !isValidHttpReleaseUrl(url)) return null;

  let mediaExpectations: JobSpec | undefined;
  if (record.s !== undefined) {
    try {
      mediaExpectations = parseJobSpec(JSON.stringify(record.s), url);
    } catch {
      return null;
    }
  }
  const category =
    typeof record.c === "string" && record.c.trim() && isCleanControlFree(record.c)
      ? record.c.trim()
      : undefined;
  const language =
    typeof record.l === "string" && record.l.trim() && isCleanControlFree(record.l)
      ? record.l.trim()
      : undefined;
  const sizeBytes =
    typeof record.sz === "number" && Number.isSafeInteger(record.sz) && record.sz > 0
      ? record.sz
      : undefined;

  let details: NzbReleaseDetails | undefined;
  if (record.d && typeof record.d === "object" && !Array.isArray(record.d)) {
    const rawDetails = record.d as Record<string, unknown>;
    const cleanStr = (val: unknown, maxLen: number): string | undefined =>
      typeof val === "string" && val.trim() && val.length <= maxLen && isCleanControlFree(val)
        ? val.trim()
        : undefined;
    const cleanPosInt = (val: unknown): number | undefined =>
      typeof val === "number" && Number.isSafeInteger(val) && val > 0 ? val : undefined;
    const commentsRaw = cleanStr(rawDetails.cm, 512);
    const comments = commentsRaw && /^https?:\/\//i.test(commentsRaw) ? commentsRaw : undefined;
    const parsedDetails: NzbReleaseDetails = {
      ...(cleanStr(rawDetails.g, 256) ? { guid: cleanStr(rawDetails.g, 256) } : {}),
      ...(cleanStr(rawDetails.p, 64) ? { pubDate: cleanStr(rawDetails.p, 64) } : {}),
      ...(comments ? { comments } : {}),
      ...(cleanPosInt(rawDetails.tv) ? { tvdbId: cleanPosInt(rawDetails.tv) } : {}),
      ...(cleanPosInt(rawDetails.tm) ? { tmdbId: cleanPosInt(rawDetails.tm) } : {}),
      ...(cleanStr(rawDetails.im, 16) ? { imdbId: cleanStr(rawDetails.im, 16) } : {}),
      ...(cleanStr(rawDetails.se, 16) ? { season: cleanStr(rawDetails.se, 16) } : {}),
      ...(cleanStr(rawDetails.ep, 16) ? { episode: cleanStr(rawDetails.ep, 16) } : {}),
      ...(cleanStr(rawDetails.r, 16) ? { resolution: cleanStr(rawDetails.r, 16) } : {}),
      ...(cleanStr(rawDetails.v, 16) ? { video: cleanStr(rawDetails.v, 16) } : {}),
      ...(cleanStr(rawDetails.a, 16) ? { audio: cleanStr(rawDetails.a, 16) } : {}),
    };
    if (Object.keys(parsedDetails).length > 0) details = parsedDetails;
  }

  return {
    title,
    url,
    ...(mediaExpectations !== undefined ? { mediaExpectations } : {}),
    ...(category ? { category } : {}),
    ...(language ? { language } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(details ? { details } : {}),
  };
}

/**
 * Decode strictly signed `v2` release tokens from `id` or `token` query parameters.
 * Legacy unsigned `encodedUrl`/`encodedTitle`/`encodedExpectations` parameters are rejected
 * fail-closed as `"invalid"` so unsigned URL smuggling cannot bypass token HMAC verification.
 */
export function decodeReleaseFromSearchParams(
  searchParams: URLSearchParams,
  signingKey: Buffer | string
): { ok: true; release: NzbRelease } | { ok: false; reason: "missing" | "invalid" } {
  const idValues = searchParams.getAll("id");
  const tokenValues = searchParams.getAll("token");
  if (idValues.length > 1 || tokenValues.length > 1) {
    return { ok: false, reason: "invalid" };
  }
  if (idValues.length === 1 && tokenValues.length === 1 && idValues[0] !== tokenValues[0]) {
    return { ok: false, reason: "invalid" };
  }
  const token = idValues[0] ?? tokenValues[0] ?? null;
  if (token !== null) {
    if (!token.trim()) return { ok: false, reason: "missing" };
    const decoded = decodeReleaseToken(token.trim(), signingKey);
    return decoded ? { ok: true, release: decoded } : { ok: false, reason: "invalid" };
  }

  // Explicitly reject legacy unsigned Base64 query parameters with "invalid" (<error code="300"/>).
  if (
    searchParams.has("encodedUrl") ||
    searchParams.has("encodedTitle") ||
    searchParams.has("encodedExpectations")
  ) {
    return { ok: false, reason: "invalid" };
  }

  return { ok: false, reason: "missing" };
}

/** Standard Newznab enclosure URL (`/api/newznab?t=get&id=<signed-v2-token>`). */
export function createFakeNzbDownloadUrl(release: NzbRelease, signingKey: Buffer | string): string {
  const token = encodeReleaseToken(release, signingKey);
  return indexerDownloadUrl(`/api/newznab?t=get&id=${token}`);
}

export function nzbAttachmentFilename(now = new Date()): string {
  const timestamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `pingufunk-${timestamp}.nzb`;
}

export function generateFakeNzb(release: NzbRelease): string {
  const encodedUrl = Buffer.from(release.url, "utf-8").toString("base64");
  const encodedTitle = Buffer.from(release.title, "utf-8").toString("base64");
  const escapedTitle = escapeXml(release.title);
  const safeSizeBytes =
    typeof release.sizeBytes === "number" &&
    Number.isSafeInteger(release.sizeBytes) &&
    release.sizeBytes > 0
      ? release.sizeBytes
      : undefined;
  const categoryMeta = release.category
    ? `\n    <meta type="category">${escapeXml(release.category)}</meta>`
    : "";
  const languageMeta = release.language
    ? `\n    <meta type="language">${escapeXml(release.language)}</meta>`
    : "";
  const sizeMeta = safeSizeBytes
    ? `\n    <meta type="${SIZE_META_TYPE}">${safeSizeBytes}</meta>`
    : "";
  const expectationsMeta =
    release.mediaExpectations === undefined
      ? ""
      : `\n    <meta type="${EXPECTATIONS_META_TYPE}">${Buffer.from(serializeJobSpec(release.mediaExpectations), "utf8").toString("base64")}</meta>`;

  // Base64 comments preserve the release identity without putting arbitrary URLs in XML comments;
  // in particular, a source URL may contain "--", which XML comments cannot represent.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE nzb PUBLIC "-//newzBin//DTD NZB 1.1//EN" "http://www.newzbin.com/DTD/nzb/nzb-1.1.dtd">
<!-- ${encodedTitle} -->
<!-- ${encodedUrl} -->
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
  <head>
    <meta type="title">${escapedTitle}</meta>${categoryMeta}${languageMeta}${sizeMeta}${expectationsMeta}
  </head>
  <file poster="${PRODUCT_NAME}" date="${Math.floor(Date.now() / 1000)}" subject="${escapedTitle}">
    <groups>
      <group>a.b.zdf</group>
    </groups>
    <segments>
      <segment bytes="${safeSizeBytes ?? 1024}" number="1">ExampleSegmentID@news.example.com</segment>
    </segments>
  </file>
</nzb>`;
}
