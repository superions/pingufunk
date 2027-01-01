import { deflateRawSync, inflateRawSync } from "node:zlib";
import { PRODUCT_NAME } from "@/lib/brand";
import { indexerDownloadUrl } from "@/lib/indexer-url";
import { isSafeDownloadUrl } from "@/lib/ip-safety";
import { JobSpecError, parseJobSpec, serializeJobSpec, type JobSpec } from "@/lib/job-spec";
import { decodeXmlEntities, escapeXml } from "@/lib/xml";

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
}

const EXPECTATIONS_META_TYPE = "pingufunk-media-expectations";
const MAX_RELEASE_TOKEN_LENGTH = 2_048;
const MAX_RELEASE_TOKEN_DECOMPRESSED_BYTES = 8_192;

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
  const rawMetadataSize = readMetaTag(nzbContent, "size");
  let sizeBytes: number | undefined;
  if (rawMetadataSize && /^\d+$/.test(rawMetadataSize)) {
    const parsedSize = Number(rawMetadataSize);
    if (Number.isSafeInteger(parsedSize) && parsedSize > 0) sizeBytes = parsedSize;
  } else {
    let segmentSum = 0;
    for (const segMatch of nzbContent.matchAll(/<segment\b[^>]*\bbytes=["'](\d+)["']/gi)) {
      const segBytes = Number(segMatch[1]);
      if (Number.isSafeInteger(segBytes) && segBytes > 0) segmentSum += segBytes;
    }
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

/**
 * Stateless compact release token (`deflateRaw` + `base64url`) for `/api/newznab?t=get&id=...`.
 * Survives container restarts and works cleanly under `PINGUFUNK_WRITES_ENABLED=0`.
 */
export function encodeReleaseToken(release: NzbRelease): string {
  const payload: Record<string, unknown> = {
    t: release.title,
    u: release.url,
  };
  if (release.mediaExpectations !== undefined) {
    payload.s = JSON.parse(serializeJobSpec(release.mediaExpectations));
  }
  if (release.category) payload.c = release.category;
  if (release.language) payload.l = release.language;
  if (
    typeof release.sizeBytes === "number" &&
    Number.isSafeInteger(release.sizeBytes) &&
    release.sizeBytes > 0
  ) {
    payload.sz = release.sizeBytes;
  }
  const compressed = deflateRawSync(Buffer.from(JSON.stringify(payload), "utf8"), { level: 9 });
  return compressed.toString("base64url");
}

/**
 * Bounded stateless decoder protecting against deflate bombs (`maxOutputLength: 8192`)
 * and oversized tokens (`<= 2048` chars). Shared by `t=get`, `t=details`, `fake_nzb_download`,
 * and SAB `mode=addurl`.
 */
function isCleanControlFree(value: string): boolean {
  return !/[\u0000-\u001f\u007f]/.test(value);
}

function isValidHttpReleaseUrl(value: string): boolean {
  return isSafeDownloadUrl(value);
}

export function decodeReleaseToken(token: string): NzbRelease | null {
  if (!token || token.length > MAX_RELEASE_TOKEN_LENGTH || !/^[A-Za-z0-9_-]+$/.test(token)) {
    return null;
  }
  let inflated: Buffer;
  try {
    inflated = inflateRawSync(Buffer.from(token, "base64url"), {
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

  return {
    title,
    url,
    ...(mediaExpectations !== undefined ? { mediaExpectations } : {}),
    ...(category ? { category } : {}),
    ...(language ? { language } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

/**
 * Decode either a compact release token (`id` / `token`) or historical Base64 query params
 * (`encodedUrl`, `encodedTitle`, `encodedExpectations`).
 */
export function decodeReleaseFromSearchParams(
  searchParams: URLSearchParams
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
    const decoded = decodeReleaseToken(token.trim());
    return decoded ? { ok: true, release: decoded } : { ok: false, reason: "invalid" };
  }

  const encodedUrls = searchParams.getAll("encodedUrl");
  const encodedTitles = searchParams.getAll("encodedTitle");
  if (encodedUrls.length > 1 || encodedTitles.length > 1) {
    return { ok: false, reason: "invalid" };
  }
  const encodedUrl = encodedUrls[0] ?? null;
  const encodedTitle = encodedTitles[0] ?? null;
  if (!encodedUrl || !encodedTitle) {
    return { ok: false, reason: "missing" };
  }
  const url = decodeBase64Utf8(encodedUrl);
  const title = decodeBase64Utf8(encodedTitle);
  if (!url || !isValidHttpReleaseUrl(url) || !title?.trim() || !isCleanControlFree(title)) {
    return { ok: false, reason: "invalid" };
  }
  let mediaExpectations: JobSpec | undefined;
  try {
    const values = searchParams.getAll("encodedExpectations");
    if (values.length > 1) return { ok: false, reason: "invalid" };
    mediaExpectations = values.length === 0 ? undefined : decodeMediaExpectations(values[0]);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  return {
    ok: true,
    release: {
      title,
      url,
      ...(mediaExpectations !== undefined ? { mediaExpectations } : {}),
    },
  };
}

/** Standard Newznab enclosure URL (`/api/newznab?t=get&id=<compact-token>`). */
export function createFakeNzbDownloadUrl(release: NzbRelease): string {
  const token = encodeReleaseToken(release);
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
  const categoryMeta = release.category
    ? `\n    <meta type="category">${escapeXml(release.category)}</meta>`
    : "";
  const languageMeta = release.language
    ? `\n    <meta type="language">${escapeXml(release.language)}</meta>`
    : "";
  const validSizeBytes =
    typeof release.sizeBytes === "number" &&
    Number.isSafeInteger(release.sizeBytes) &&
    release.sizeBytes > 0
      ? release.sizeBytes
      : undefined;
  const sizeMeta = validSizeBytes ? `\n    <meta type="size">${validSizeBytes}</meta>` : "";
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
      <segment bytes="${validSizeBytes ?? 1024}" number="1">ExampleSegmentID@news.example.com</segment>
    </segments>
  </file>
</nzb>`;
}
