import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { parseSabSpeedLimitInput } from "@/lib/bandwidth-policy";
import { clearSettingsCache } from "@/lib/settings";
import { describeError, logger } from "@/lib/logger";
import { recordActivity } from "@/lib/activity-log";
import { SourceAdmissionError } from "@/lib/source-admission";
import {
  InvalidDownloadInputError,
  UnsafeDownloadPathError,
  validateReleaseTitle,
} from "@/lib/download-paths";
import { JobSpecError } from "@/lib/job-spec";
import { writesEnabled } from "@/lib/write-gate";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { DownloadReadError, parseDownloadRead } from "@/lib/download-read";
import { verifyApiKey } from "@/lib/api-key-auth";
import { decodeReleaseFromSearchParams } from "@/protocol/nzb-release";
import {
  ENQUEUE_KEY_HEADER,
  EnqueueConflictError,
  EnqueueRequestError,
  parseEnqueueKey,
  parseSabPostBody,
  resolveSabParameter,
} from "@/lib/enqueue-request";
import {
  addToQueue,
  changeQueueCategory,
  deleteHistoryItems,
  deleteQueueItems,
  getCategoriesResponse,
  getConfigResponse,
  getFullStatus,
  getHistory,
  getQueue,
  normalizeSabPriority,
  parseNzbContent,
  pauseQueueItems,
  resumeQueueItems,
  retryDownload,
  setQueuePriority,
} from "@/downloads/download";

const MAX_BULK_IDS = 100;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function sabError(error: string, status: number): NextResponse {
  return NextResponse.json(
    { status: false, error },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

function parseSabIdList(value: string | null): string[] | "all" | null {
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

/**
 * Resolve an `addurl` target strictly in-process (zero outbound `fetch()` calls, eliminating SSRF
 * and reverse-proxy self-deadlocks). Accepts only Pingufunk's own NZB URLs matching either the
 * active request origin or `PINGUFUNK_PUBLIC_URL`.
 */
function resolveInternalAddUrl(rawUrl: string, request: NextRequest) {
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

  const allowedBases: Array<{ origin: string; basePath: string }> = [
    { origin: new URL(request.url).origin, basePath: "/" },
  ];
  const publicUrl = process.env.PINGUFUNK_PUBLIC_URL?.trim();
  if (publicUrl) {
    try {
      const parsedPublic = new URL(publicUrl);
      const basePath = parsedPublic.pathname.replace(/\/+$/, "") + "/";
      allowedBases.push({ origin: parsedPublic.origin, basePath });
    } catch {
      // Ignore invalid env value; only valid configured origins are admitted.
    }
  }

  if (!allowedBases.some((allowed) => target.origin === allowed.origin)) {
    throw new InvalidDownloadInputError("Only Pingufunk NZB URLs are permitted for addurl");
  }

  let matchedRelativePath: string | null = null;
  for (const allowed of allowedBases) {
    if (target.origin !== allowed.origin || !target.pathname.startsWith(allowed.basePath)) {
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

  // Decode in-process; extra query params such as `&apikey=...` are ignored and never logged.
  const decoded = decodeReleaseFromSearchParams(target.searchParams);
  if (!decoded.ok) {
    throw new InvalidDownloadInputError("Invalid or malformed Pingufunk NZB URL");
  }
  return decoded.release;
}

/** Bound read responses, including an established socket to an unavailable DB.
 * Prisma reads cannot be cancelled here; their eventual result is ignored.
 * Never wrap mutations: a timeout must not suggest a failed write is retry-safe.
 */
async function boundedRead<T>(operation: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Download read deadline exceeded")), 8000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function handleAddUrl(
  request: NextRequest,
  rawUrl: string | null,
  cat: string,
  nzbName: string | null,
  rawPriority: string | null,
  enqueueKey: string | undefined
): Promise<NextResponse> {
  if (!writesEnabled()) {
    return sabError("Maintenance: writes disabled", 503);
  }
  if (!rawUrl || !rawUrl.trim()) {
    return sabError("Missing NZB URL", 400);
  }
  const release = resolveInternalAddUrl(rawUrl, request);
  if (release.mediaExpectations?.programmeBinding) {
    const { validateReleaseSource } = await import("@/downloads/source-enqueue");
    await validateReleaseSource(release.url, release.mediaExpectations);
  }
  const title = nzbName?.trim() ? nzbName.trim() : release.title;
  validateReleaseTitle(title);
  const { priority, pause } = normalizeSabPriority(rawPriority);
  const queueItem = await addToQueue(
    release.url,
    title,
    cat,
    release.mediaExpectations,
    enqueueKey,
    { priority, paused: pause }
  );
  recordActivity({
    category: "download",
    type: "sab.addurl",
    target: title,
    outcome: "ok",
  });
  return NextResponse.json({
    status: true,
    nzo_ids: [queueItem.id],
  });
}

async function handleQueueMutation(
  name: string,
  value: string | null,
  value2: string | null,
  delFiles: boolean
): Promise<NextResponse> {
  if (!writesEnabled()) {
    return sabError("Maintenance: writes disabled", 503);
  }
  switch (name) {
    case "delete": {
      const ids = parseSabIdList(value);
      if (!ids) return sabError("Missing item id", 400);
      const deleted = await deleteQueueItems(ids, delFiles);
      if (deleted > 0 || ids === "all") {
        recordActivity({
          category: "download",
          type: "sab.queue.delete",
          target: ids === "all" ? "all" : ids.join(","),
          outcome: "ok",
        });
      }
      // SABnzbd delete is idempotent: return status:true if an item was already removed.
      return NextResponse.json({ status: true });
    }

    case "pause": {
      const ids = value ? parseSabIdList(value) : null;
      if (ids === "all") {
        await pauseQueueItems(null);
        return NextResponse.json({ status: true });
      }
      const ok = await pauseQueueItems(ids);
      if (!ok) return sabError("Item not found", 404);
      recordActivity({
        category: "download",
        type: "sab.queue.pause",
        target: ids ? ids.join(",") : "all",
        outcome: "ok",
      });
      return NextResponse.json({ status: true });
    }

    case "resume": {
      const ids = value ? parseSabIdList(value) : null;
      if (ids === "all") {
        await resumeQueueItems(null);
        return NextResponse.json({ status: true });
      }
      const ok = await resumeQueueItems(ids);
      if (!ok) return sabError("Item not found", 404);
      recordActivity({
        category: "download",
        type: "sab.queue.resume",
        target: ids ? ids.join(",") : "all",
        outcome: "ok",
      });
      return NextResponse.json({ status: true });
    }

    case "priority": {
      const ids = parseSabIdList(value);
      if (!ids || ids === "all" || value2 === null) {
        return sabError("Missing priority parameters", 400);
      }
      const ok = await setQueuePriority(ids, value2);
      if (!ok) return sabError("Item not found", 404);
      recordActivity({
        category: "download",
        type: "sab.queue.priority",
        target: `${ids.join(",")}:${value2}`,
        outcome: "ok",
      });
      return NextResponse.json({ status: true });
    }

    case "change_cat": {
      const ids = parseSabIdList(value);
      if (!ids || ids === "all" || !value2) {
        return sabError("Missing category parameters", 400);
      }
      const ok = await changeQueueCategory(ids, value2);
      if (!ok) return sabError("Item not found", 404);
      recordActivity({
        category: "download",
        type: "sab.queue.change_cat",
        target: `${ids.join(",")}:${value2}`,
        outcome: "ok",
      });
      return NextResponse.json({ status: true });
    }

    default:
      return sabError("Invalid queue action", 400);
  }
}

/** Both shipped SAB URLs share status, mutation and redacted failure contracts. */
export async function GET(request: NextRequest) {
  try {
    const response = await getResponse(request);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    if (error instanceof DownloadReadError || error instanceof InvalidDownloadInputError) {
      return sabError(error.message, 400);
    }
    if (error instanceof UnsafeDownloadPathError || error instanceof SourceAdmissionError) {
      return sabError(error.message, 409);
    }
    if (error instanceof EnqueueRequestError) {
      return sabError(error.message, error.status);
    }
    if (error instanceof EnqueueConflictError) {
      return sabError(error.message, 409);
    }
    if (error instanceof JobSpecError) {
      return sabError(error.message, 400);
    }
    logger.error("SAB", "Failed to read download API", {
      mode: request.nextUrl.searchParams.get("mode") ?? "unknown",
      ...describeError(error),
    });
    return sabError("Failed to read download API", 500);
  }
}

async function handleSetSpeedLimit(rawValue: string | null): Promise<NextResponse> {
  if (!writesEnabled()) {
    return sabError("Maintenance: writes disabled", 503);
  }
  const kbps = parseSabSpeedLimitInput(rawValue);
  if (kbps === null) {
    return sabError("Invalid speedlimit value", 400);
  }
  await prisma.config.upsert({
    where: { key: "download.speedLimitKbps" },
    create: { key: "download.speedLimitKbps", value: String(kbps) },
    update: { value: String(kbps) },
  });
  clearSettingsCache();
  recordActivity({
    category: "download",
    type: "sab.speedlimit",
    target: kbps > 0 ? `${kbps} KB/s` : "unlimited",
    outcome: "ok",
  });
  return NextResponse.json({
    status: true,
    speedlimit: String(kbps),
    speedlimit_abs: String(kbps * 1024),
  });
}

async function getResponse(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const mode = searchParams.get("mode");
  const name = searchParams.get("name");
  const value = searchParams.get("value");
  const value2 = searchParams.get("value2");
  const delFiles = searchParams.get("del_files") === "1";

  // `mode=version` is publicly readable per SABnzbd specification.
  if (mode === "version") {
    return NextResponse.json({ version: "4.3.3" });
  }

  // Block cross-site browser CSRF against mutating SAB GET actions while keeping Arr/CLI clients untouched.
  const isMutatingGet =
    mode === "pause" ||
    mode === "resume" ||
    mode === "addurl" ||
    mode === "config" ||
    (mode === "queue" && Boolean(name)) ||
    (mode === "history" && Boolean(name));
  if (isMutatingGet && checkCsrfOrigin(request, { includeGet: true })) {
    return sabError("Cross-origin request blocked", 403);
  }

  // Optional secret API-key guard; bounded against frozen DB sockets and fail-closed on misconfiguration.
  const auth = await boundedRead(() => verifyApiKey(request));
  if (!auth.ok) {
    return auth.reason === "misconfigured"
      ? sabError("API key configuration unavailable", 503)
      : sabError("API Key Incorrect", 401);
  }

  switch (mode) {
    case "get_config":
      return NextResponse.json(await boundedRead(getConfigResponse));

    case "config": {
      if (name === "set_speedlimit" || name === "speedlimit") {
        return handleSetSpeedLimit(value);
      }
      return sabError("Unsupported config action", 400);
    }

    case "get_cats":
      return NextResponse.json(await boundedRead(getCategoriesResponse));

    case "fullstatus":
    case "status":
    case "qstatus":
      return NextResponse.json(await boundedRead(getFullStatus));

    case "pause": {
      if (!writesEnabled()) return sabError("Maintenance: writes disabled", 503);
      await pauseQueueItems(null);
      recordActivity({ category: "download", type: "sab.pause", target: "queue", outcome: "ok" });
      return NextResponse.json({ status: true });
    }

    case "resume": {
      if (!writesEnabled()) return sabError("Maintenance: writes disabled", 503);
      await resumeQueueItems(null);
      recordActivity({ category: "download", type: "sab.resume", target: "queue", outcome: "ok" });
      return NextResponse.json({ status: true });
    }

    case "addurl": {
      const cat = searchParams.get("cat") || "default";
      const nzbName = searchParams.get("nzbname");
      const priority = searchParams.get("priority");
      const key = parseEnqueueKey(request.headers.get(ENQUEUE_KEY_HEADER));
      return handleAddUrl(request, name, cat, nzbName, priority, key);
    }

    case "queue": {
      if (name) {
        return handleQueueMutation(name, value, value2, delFiles);
      }
      const options = parseDownloadRead(searchParams, "queue");
      const queue = await boundedRead(() => getQueue(options));
      return NextResponse.json({ queue });
    }

    case "history": {
      if (name && !writesEnabled()) {
        return sabError("Maintenance: writes disabled", 503);
      }
      // Handle history deletion (single id, comma list <=100, or "all")
      if (name === "delete" && value) {
        try {
          const ids = parseSabIdList(value);
          if (!ids) return sabError("Invalid item id", 400);
          const deleted = await deleteHistoryItems(ids, delFiles);
          if (deleted > 0 || ids === "all") {
            recordActivity({
              category: "download",
              type: "sab.delete",
              target: ids === "all" ? "all" : ids.join(","),
              outcome: "ok",
            });
          }
          // SABnzbd history delete is idempotent: Sonarr/Radarr treat 404 on duplicate cleanup as a client failure.
          return NextResponse.json({ status: true });
        } catch (error) {
          if (
            error instanceof UnsafeDownloadPathError ||
            error instanceof InvalidDownloadInputError
          ) {
            return sabError(error.message, 409);
          }
          throw error;
        }
      }

      // Handle retry
      if (name === "retry" && value) {
        try {
          const result = await retryDownload(value);
          if (result) {
            recordActivity({
              category: "download",
              type: "sab.retry",
              target: value,
              outcome: "ok",
            });
            return NextResponse.json({ status: true, nzo_id: result.id });
          }
          return sabError("Item not found", 404);
        } catch (error) {
          if (error instanceof InvalidDownloadInputError || error instanceof JobSpecError) {
            return sabError(error.message, 409);
          }
          throw error;
        }
      }

      // Return history list
      const options = parseDownloadRead(searchParams, "history");
      const history = await boundedRead(() => getHistory(options));
      return NextResponse.json({ history });
    }

    default:
      return sabError("Invalid mode", 400);
  }
}

export async function POST(request: NextRequest) {
  if (checkCsrfOrigin(request)) {
    return sabError("Cross-origin request blocked", 403);
  }
  if (!writesEnabled()) {
    return sabError("Maintenance: writes disabled", 503);
  }

  const searchParams = request.nextUrl.searchParams;
  let categoryForLog = "default";

  try {
    if (request.nextUrl.search.length > 16_384) {
      throw new EnqueueRequestError("Invalid enqueue parameters");
    }

    const { fields, nzbContent } = await parseSabPostBody(request);
    const mode = resolveSabParameter(searchParams, fields, "mode");
    // Reject conflicting query vs form `apikey` before verifying credentials.
    const mergedApiKey = resolveSabParameter(searchParams, fields, "apikey");

    // Optional secret API-key guard accepting query `apikey`, form `apikey`, or `X-Api-Key`.
    const auth = await boundedRead(() => verifyApiKey(request, { formApiKey: mergedApiKey }));
    if (!auth.ok) {
      return auth.reason === "misconfigured"
        ? sabError("API key configuration unavailable", 503)
        : sabError("API Key Incorrect", 401);
    }

    const cat = resolveSabParameter(searchParams, fields, "cat") || "default";
    categoryForLog = cat;
    const nzbName = resolveSabParameter(searchParams, fields, "nzbname");
    const rawPriority = resolveSabParameter(searchParams, fields, "priority");
    // Validate optional `pp` (post-processing) conflict even though Pingufunk ignores SAB PP scripts
    resolveSabParameter(searchParams, fields, "pp");

    const key = parseEnqueueKey(request.headers.get(ENQUEUE_KEY_HEADER));

    if (mode === "addurl") {
      const targetUrl = resolveSabParameter(searchParams, fields, "name");
      return await handleAddUrl(request, targetUrl, cat, nzbName, rawPriority, key);
    }

    if (mode === "pause") {
      await pauseQueueItems(null);
      return NextResponse.json({ status: true });
    }

    if (mode === "resume") {
      await resumeQueueItems(null);
      return NextResponse.json({ status: true });
    }

    if (mode === "config") {
      const name = resolveSabParameter(searchParams, fields, "name");
      const value = resolveSabParameter(searchParams, fields, "value");
      if (name === "set_speedlimit" || name === "speedlimit") {
        return await handleSetSpeedLimit(value);
      }
      return sabError("Unsupported config action", 400);
    }

    if (mode !== "addfile") {
      return sabError("Invalid mode", 400);
    }

    if (!nzbContent) {
      return sabError("Empty NZB body", 400);
    }

    const parsed = parseNzbContent(nzbContent);
    if (!parsed) {
      return sabError("Invalid NZB format", 400);
    }

    const { title: parsedTitle, url, mediaExpectations } = parsed;
    const finalTitle = nzbName?.trim() ? nzbName.trim() : parsedTitle;
    const { priority, pause } = normalizeSabPriority(rawPriority);
    const hasCustomOptions = priority !== 0 || pause;

    // Preserve exact argument signature for default priority=0 / non-paused calls (unit test compatibility).
    const queueItem = hasCustomOptions
      ? await addToQueue(url, finalTitle, cat, mediaExpectations, key, { priority, paused: pause })
      : key !== undefined
        ? await addToQueue(url, finalTitle, cat, mediaExpectations, key)
        : mediaExpectations === undefined
          ? await addToQueue(url, finalTitle, cat)
          : await addToQueue(url, finalTitle, cat, mediaExpectations);

    recordActivity({
      category: "download",
      type: "sab.addfile",
      target: finalTitle,
      outcome: "ok",
    });

    return NextResponse.json({
      status: true,
      nzo_ids: [queueItem.id],
    });
  } catch (error) {
    const summary = describeError(error);
    if (error instanceof EnqueueRequestError) {
      return sabError(error.message, error.status);
    }
    if (error instanceof SourceAdmissionError || error instanceof EnqueueConflictError) {
      return sabError(error.message, 409);
    }
    logger.error("SAB", "Error adding file to download queue", {
      category: categoryForLog,
      ...summary,
    });
    recordActivity({
      category: "download",
      type: "sab.addfile",
      target: categoryForLog,
      outcome: "error",
      errorCode: summary.code ?? summary.errorName,
    });
    if (error instanceof InvalidDownloadInputError || error instanceof JobSpecError) {
      return sabError(error.message, 400);
    }
    return sabError("Failed to add file", 500);
  }
}
