import * as fs from "fs/promises";
import type { TransferFailure } from "@/lib/download-failure";

interface ResumeValidator {
  etag: string | null;
  lastModified: string | null;
  totalLength: number | null;
}

export async function writeResumeSidecar(
  sidecarPath: string,
  validator: ResumeValidator
): Promise<void> {
  try {
    await fs.writeFile(sidecarPath, JSON.stringify(validator), "utf8");
  } catch {
    /* Best-effort sidecar; missing sidecar simply falls back to byte-0 restart. */
  }
}

export async function readResumeSidecar(sidecarPath: string): Promise<ResumeValidator | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(sidecarPath, "utf8")) as Partial<ResumeValidator>;
    return {
      etag: typeof parsed.etag === "string" ? parsed.etag : null,
      lastModified: typeof parsed.lastModified === "string" ? parsed.lastModified : null,
      totalLength:
        typeof parsed.totalLength === "number" && Number.isSafeInteger(parsed.totalLength)
          ? parsed.totalLength
          : null,
    };
  } catch {
    return null;
  }
}

export function parseContentLengthHeader(response: Response): {
  ok: boolean;
  reliable: boolean;
  length: number;
} {
  const lengthHeader = response.headers.get("content-length");
  const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
  const reliable = lengthHeader !== null && (!encoding || encoding === "identity");
  if (reliable && (!/^\d+$/.test(lengthHeader) || !Number.isSafeInteger(Number(lengthHeader)))) {
    return { ok: false, reliable: true, length: 0 };
  }
  return { ok: true, reliable, length: reliable ? Number(lengthHeader) : 0 };
}

function parseContentRange(header: string | null) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header ?? "");
  if (!match) return null;
  const [start, end, total] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return [start, end, total].every(Number.isSafeInteger) ? { start, end, total } : null;
}

/** Build Range/If-Range headers for chunked transfers or validated progressive resume. */
export async function prepareResumeRequest(params: {
  offset: number;
  fileCreated: boolean;
  chunkSize?: number;
  entityTag: string | null;
  sidecarPath: string;
}): Promise<{
  headers: Record<string, string>;
  attemptingProgressiveResume: boolean;
  storedValidator: ResumeValidator | null;
  resetToZero: boolean;
}> {
  const headers: Record<string, string> = {};
  if (params.chunkSize) {
    headers.Range = `bytes=${params.offset}-${params.offset + params.chunkSize - 1}`;
    headers["Accept-Encoding"] = "identity";
    if (params.entityTag && !params.entityTag.startsWith("W/")) {
      headers["If-Range"] = params.entityTag;
    }
    return {
      headers,
      attemptingProgressiveResume: false,
      storedValidator: null,
      resetToZero: false,
    };
  }
  if (params.offset > 0 && params.fileCreated) {
    const storedValidator = await readResumeSidecar(params.sidecarPath);
    const ifRangeToken =
      storedValidator?.etag && !storedValidator.etag.startsWith("W/")
        ? storedValidator.etag
        : storedValidator?.lastModified;
    if (storedValidator && storedValidator.totalLength !== null && ifRangeToken) {
      headers.Range = `bytes=${params.offset}-`;
      headers["If-Range"] = ifRangeToken;
      headers["Accept-Encoding"] = "identity";
      return { headers, attemptingProgressiveResume: true, storedValidator, resetToZero: false };
    }
    return {
      headers,
      attemptingProgressiveResume: false,
      storedValidator: null,
      resetToZero: true,
    };
  }
  return { headers, attemptingProgressiveResume: false, storedValidator: null, resetToZero: false };
}

/** Validate a chunked HTTP 206 Partial Content response against expected offset, length, and ETag. */
export function validateChunkedRangeResponse(p: {
  status: number;
  contentRangeHeader: string | null;
  reliableLength: boolean;
  contentLength: number;
  offset: number;
  chunkSize: number;
  expectedBytes: number | null;
  maxBytes: number;
  entityTag: string | null;
  responseEtag: string | null;
}):
  | { ok: true; total: number; nextEntityTag: string | null }
  | { ok: false; reason: TransferFailure["reason"] } {
  const range = parseContentRange(p.contentRangeHeader);
  if (
    p.status !== 206 ||
    !p.reliableLength ||
    !range ||
    range.total <= 0 ||
    range.start !== p.offset ||
    range.end !== Math.min(p.offset + p.chunkSize, range.total) - 1 ||
    range.end < range.start ||
    p.contentLength !== range.end - range.start + 1 ||
    (p.expectedBytes !== null && p.expectedBytes !== range.total) ||
    (p.offset > 0 && p.entityTag !== p.responseEtag)
  ) {
    return { ok: false, reason: "invalid_range" };
  }
  if (range.total > p.maxBytes) return { ok: false, reason: "size_limit_exceeded" };
  return {
    ok: true,
    total: range.total,
    nextEntityTag: p.offset === 0 ? p.responseEtag : p.entityTag,
  };
}

/** Validate a progressive resume response (206 append vs 200 full restart vs validator mismatch). */
export function evaluateProgressiveResumeResponse(p: {
  status: number;
  contentRangeHeader: string | null;
  reliableLength: boolean;
  contentLength: number;
  offset: number;
  maxBytes: number;
  storedValidator: ResumeValidator;
  responseEtag: string | null;
  responseLastModified: string | null;
}):
  | { action: "append"; expectedBytes: number }
  | { action: "restart-zero-immediately" }
  | { action: "restart-zero-from-200"; expectedBytes: number | null }
  | { action: "fail"; reason: TransferFailure["reason"] } {
  if (p.status === 206) {
    const range = parseContentRange(p.contentRangeHeader);
    const etagMismatch =
      p.storedValidator.etag !== null &&
      p.responseEtag !== null &&
      p.responseEtag !== p.storedValidator.etag;
    const lastModMismatch =
      p.storedValidator.etag === null &&
      p.storedValidator.lastModified !== null &&
      p.responseLastModified !== null &&
      p.responseLastModified !== p.storedValidator.lastModified;
    if (
      !p.reliableLength ||
      !range ||
      range.start !== p.offset ||
      range.total !== p.storedValidator.totalLength ||
      range.end !== range.total - 1 ||
      p.contentLength !== range.end - range.start + 1 ||
      etagMismatch ||
      lastModMismatch
    ) {
      return { action: "restart-zero-immediately" };
    }
    return range.total > p.maxBytes
      ? { action: "fail", reason: "size_limit_exceeded" }
      : { action: "append", expectedBytes: range.total };
  }
  if (p.status === 200) {
    const expectedBytes = p.reliableLength ? p.contentLength : null;
    return expectedBytes !== null && expectedBytes > p.maxBytes
      ? { action: "fail", reason: "size_limit_exceeded" }
      : { action: "restart-zero-from-200", expectedBytes };
  }
  return { action: "fail", reason: "http_status" };
}
