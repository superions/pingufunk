import { NextRequest, NextResponse } from "next/server";
import { getPublicUrl } from "@/lib/env";
import { PingufunkError } from "@/lib/errors";
import { describeError, logger } from "@/lib/logger";
import { recordActivity } from "@/lib/activity-log";
import { InvalidDownloadInputError } from "@/lib/download-paths";
import {
  ENQUEUE_KEY_HEADER,
  EnqueueConflictError,
  EnqueueRequestError,
  parseEnqueueKey,
  parseSabPostBody,
  resolveSabParameter,
} from "@/lib/enqueue-request";
import { SourceAdmissionError } from "@/lib/source-admission";
import { decodeReleaseFromSearchParams } from "@/protocol/nzb-release";

const MAX_BULK_IDS = 100;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function sabError(error: string, status: number): NextResponse {
  return NextResponse.json(
    { status: false, error },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

export function isMutatingSabGet(mode: string | null, name: string | null): boolean {
  return (
    mode === "pause" ||
    mode === "resume" ||
    mode === "addurl" ||
    mode === "config" ||
    mode === "switch" ||
    (mode === "warnings" && name === "clear") ||
    (mode === "queue" && Boolean(name)) ||
    (mode === "history" && Boolean(name))
  );
}

export function parseSabIdList(value: string | null): string[] | "all" | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed === "all") return "all";
  const parts = trimmed.split(",").map((part) => part.trim());
  if (
    parts.length === 0 ||
    parts.length > MAX_BULK_IDS ||
    parts.some((id) => !ID_PATTERN.test(id))
  ) {
    throw new InvalidDownloadInputError("Invalid nzo_id list");
  }
  return [...new Set(parts)];
}

export function parseSabHistoryIdList(
  value: string | null
): string[] | "all" | "completed" | "failed" | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed === "all" || trimmed === "completed" || trimmed === "failed") {
    return trimmed;
  }
  return parseSabIdList(trimmed);
}

function effectiveUrlPort(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

function isInternalContainerHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!normalized) return false;
  if (normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1") {
    return true;
  }
  // Single-label Docker/Podman/Kubernetes service hostname (e.g. `pingufunk`, `pingufunk-app`)
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(normalized)) {
    return true;
  }
  // Local/internal cluster DNS suffixes
  if (
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".lan") ||
    normalized.endsWith(".svc.cluster.local")
  ) {
    return true;
  }
  // RFC1918 private container bridge IPv4 ranges (explicitly excludes 169.254.x.x cloud metadata)
  const octets = normalized.split(".").map(Number);
  if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    if (octets[0] === 10) return true;
    if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
    if (octets[0] === 192 && octets[1] === 168) return true;
  }
  return false;
}

/**
 * Resolve an `addurl` target strictly in-process (zero outbound `fetch()` calls, eliminating SSRF
 * and reverse-proxy self-deadlocks). Accepts only Pingufunk's own NZB URLs matching the active
 * request origin, `Host` header, `PINGUFUNK_PUBLIC_URL`, or a same-port internal container origin.
 */
export function resolveInternalAddUrl(
  rawUrl: string,
  request: NextRequest,
  signingKey: Buffer | string
) {
  let target: URL;
  try {
    target = new URL(rawUrl.trim());
  } catch {
    throw new InvalidDownloadInputError("Invalid addurl target");
  }

  if (
    !["http:", "https:"].includes(target.protocol) ||
    target.username !== "" ||
    target.password !== ""
  ) {
    throw new InvalidDownloadInputError("Unsupported addurl target");
  }

  const requestUrl = new URL(request.url);
  const allowedBases: Array<{ origin: string; basePath: string }> = [
    { origin: requestUrl.origin, basePath: "/" },
  ];
  const hostHeader = request.headers.get("host")?.trim();
  if (hostHeader && /^[a-zA-Z0-9.:[\]-]+$/.test(hostHeader)) {
    try {
      const hostOrigin = new URL(`${requestUrl.protocol}//${hostHeader}`).origin;
      if (!allowedBases.some((entry) => entry.origin === hostOrigin)) {
        allowedBases.push({ origin: hostOrigin, basePath: "/" });
      }
    } catch {
      /* Ignore malformed Host header */
    }
  }
  const publicUrl = getPublicUrl();
  if (publicUrl) {
    allowedBases.push({ origin: publicUrl.origin, basePath: publicUrl.basePath });
  }

  const configuredListenPort = process.env.PORT?.trim() || "6767";
  const allowedInternalPorts = new Set([effectiveUrlPort(requestUrl), configuredListenPort]);
  const isAllowedOrigin = allowedBases.some((allowed) => target.origin === allowed.origin);
  const isAllowedInternalContainerOrigin =
    !isAllowedOrigin &&
    isInternalContainerHostname(target.hostname) &&
    allowedInternalPorts.has(effectiveUrlPort(target));

  if (!isAllowedOrigin && !isAllowedInternalContainerOrigin) {
    throw new InvalidDownloadInputError("Only Pingufunk NZB URLs are permitted for addurl");
  }

  const candidateBases = isAllowedOrigin
    ? allowedBases.filter((allowed) => target.origin === allowed.origin)
    : [
        { origin: target.origin, basePath: "/" },
        ...(publicUrl ? [{ origin: target.origin, basePath: publicUrl.basePath }] : []),
      ];

  let matchedRelativePath: string | null = null;
  for (const allowed of candidateBases) {
    if (!target.pathname.startsWith(allowed.basePath)) {
      continue;
    }
    const candidate = target.pathname.slice(allowed.basePath.length).replace(/\/+$/, "");
    if (
      candidate === "api/newznab" ||
      candidate === "api/newznab/api" ||
      candidate === "api/newznab/fake_nzb_download"
    ) {
      matchedRelativePath = candidate;
      break;
    }
  }

  const isNewznabGet =
    (matchedRelativePath === "api/newznab" || matchedRelativePath === "api/newznab/api") &&
    target.searchParams.get("t") === "get";
  const isLegacyDownload = matchedRelativePath === "api/newznab/fake_nzb_download";

  if (!isNewznabGet && !isLegacyDownload) {
    throw new InvalidDownloadInputError("Unsupported Pingufunk NZB path for addurl");
  }

  // Decode in-process with HMAC verification; extra query params such as `&apikey=...` are ignored and never logged.
  const decoded = decodeReleaseFromSearchParams(target.searchParams, signingKey);
  if (!decoded.ok) {
    throw new InvalidDownloadInputError("Invalid or malformed Pingufunk NZB URL");
  }
  return decoded.release;
}

interface ParsedSabPostParams {
  mode: string | null;
  mergedApiKey: string | null;
  cat: string;
  nzbName: string | null;
  rawPriority: string | null;
  enqueueKey: string | undefined;
  fields: Record<string, string>;
  nzbContent: string | null;
}

/** Parse and conflict-check all SABnzbd POST query + form parameters before dispatch. */
export async function parseSabPostParams(request: NextRequest): Promise<ParsedSabPostParams> {
  if (request.nextUrl.search.length > 16_384) {
    throw new EnqueueRequestError("Invalid enqueue parameters");
  }
  const searchParams = request.nextUrl.searchParams;
  const { fields, nzbContent } = await parseSabPostBody(request);
  const mode = resolveSabParameter(searchParams, fields, "mode");
  const mergedApiKey = resolveSabParameter(searchParams, fields, "apikey");
  const cat = resolveSabParameter(searchParams, fields, "cat") || "default";
  const nzbName = resolveSabParameter(searchParams, fields, "nzbname");
  const rawPriority = resolveSabParameter(searchParams, fields, "priority");
  // Validate optional `pp` (post-processing) conflict even though Pingufunk ignores SAB PP scripts.
  resolveSabParameter(searchParams, fields, "pp");
  const enqueueKey = parseEnqueueKey(request.headers.get(ENQUEUE_KEY_HEADER));
  return { mode, mergedApiKey, cat, nzbName, rawPriority, enqueueKey, fields, nzbContent };
}

/** Map domain errors on external SAB GET routes preserving shipped 400/409/500 semantics. */
export function mapSabGetError(error: unknown, mode: string | null): NextResponse {
  if (error instanceof PingufunkError && error.httpStatus < 500) {
    return sabError(error.safeMessage, error.httpStatus);
  }
  logger.error("SAB", "Failed to read download API", {
    mode: mode ?? "unknown",
    ...describeError(error),
  });
  return sabError("Failed to read download API", 500);
}

/** Map domain errors on external SAB POST routes preserving shipped 400/408/409/413/500/503 semantics. */
export function mapSabPostError(error: unknown, category: string): NextResponse {
  if (error instanceof EnqueueRequestError) {
    return sabError(error.safeMessage, error.httpStatus);
  }
  if (error instanceof SourceAdmissionError || error instanceof EnqueueConflictError) {
    return sabError(error.safeMessage, 409);
  }
  const summary = describeError(error);
  logger.error("SAB", "Error adding file to download queue", {
    category,
    ...summary,
  });
  recordActivity({
    category: "download",
    type: "sab.addfile",
    target: category,
    outcome: "error",
    errorCode: summary.code ?? summary.errorName,
  });
  if (error instanceof PingufunkError && error.httpStatus < 500) {
    return sabError(error.safeMessage, error.httpStatus);
  }
  return sabError("Failed to add file", 500);
}
