import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { parseSabSpeedLimitInput } from "@/lib/bandwidth-policy";
import { clearSettingsCache } from "@/lib/settings";
import { recordActivity } from "@/lib/activity-log";
import { boundedRead } from "@/lib/errors";
import {
  InvalidDownloadInputError,
  UnsafeDownloadPathError,
  validateReleaseTitle,
} from "@/lib/download-paths";
import { JobSpecError } from "@/lib/job-spec";
import { writesEnabled } from "@/lib/write-gate";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { parseDownloadRead } from "@/lib/download-read";
import { verifyApiKey } from "@/lib/api-key-auth";
import { parseNzbContent } from "@/protocol/nzb-release";
import { ENQUEUE_KEY_HEADER, parseEnqueueKey, resolveSabParameter } from "@/lib/enqueue-request";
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
  pauseQueueItems,
  resumeQueueItems,
  retryDownload,
  setQueuePriority,
} from "@/downloads/download";
import {
  isMutatingSabGet,
  mapSabGetError,
  mapSabPostError,
  parseSabHistoryDeleteSelector,
  parseSabIdList,
  parseSabPostParams,
  resolveInternalAddUrl,
  sabError,
} from "./sab-request-parsers";

function recordSabActivity(type: string, target: string): void {
  recordActivity({ category: "download", type, target, outcome: "ok" });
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
    {
      priority,
      paused: pause,
      ...(release.sizeBytes !== undefined ? { sizeBytes: release.sizeBytes } : {}),
    }
  );
  recordSabActivity("sab.addurl", title);
  return NextResponse.json({ status: true, nzo_ids: [queueItem.id] });
}

async function handleQueueMutation(
  name: string,
  value: string | null,
  value2: string | null,
  delFiles: boolean
): Promise<NextResponse> {
  if (!writesEnabled()) return sabError("Maintenance: writes disabled", 503);
  switch (name) {
    case "delete": {
      const ids = parseSabIdList(value);
      if (!ids) return sabError("Missing item id", 400);
      const deleted = await deleteQueueItems(ids, delFiles);
      if (deleted > 0 || ids === "all") {
        recordSabActivity("sab.queue.delete", ids === "all" ? "all" : ids.join(","));
      }
      // SABnzbd delete is idempotent: return status:true if an item was already removed.
      return NextResponse.json({ status: true });
    }
    case "pause":
    case "resume": {
      const ids = value ? parseSabIdList(value) : null;
      const mutate = name === "pause" ? pauseQueueItems : resumeQueueItems;
      if (ids === "all") {
        await mutate(null);
        return NextResponse.json({ status: true });
      }
      if (!(await mutate(ids))) return sabError("Item not found", 404);
      recordSabActivity(`sab.queue.${name}`, ids ? ids.join(",") : "all");
      return NextResponse.json({ status: true });
    }
    case "priority": {
      const ids = parseSabIdList(value);
      if (!ids || ids === "all" || value2 === null) {
        return sabError("Missing priority parameters", 400);
      }
      if (!(await setQueuePriority(ids, value2))) return sabError("Item not found", 404);
      recordSabActivity("sab.queue.priority", `${ids.join(",")}:${value2}`);
      return NextResponse.json({ status: true });
    }
    case "change_cat": {
      const ids = parseSabIdList(value);
      if (!ids || ids === "all" || !value2) {
        return sabError("Missing category parameters", 400);
      }
      if (!(await changeQueueCategory(ids, value2))) return sabError("Item not found", 404);
      recordSabActivity("sab.queue.change_cat", `${ids.join(",")}:${value2}`);
      return NextResponse.json({ status: true });
    }
    default:
      return sabError("Invalid queue action", 400);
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

async function handleHistoryAction(
  name: string,
  value: string,
  delFiles: boolean
): Promise<NextResponse> {
  if (name === "delete") {
    try {
      const selector = parseSabHistoryDeleteSelector(value);
      if (!selector) return sabError("Invalid item id", 400);
      const deleted = await deleteHistoryItems(selector, delFiles);
      if (deleted > 0 || typeof selector === "string") {
        recordActivity({
          category: "download",
          type: "sab.delete",
          target: typeof selector === "string" ? selector : selector.join(","),
          outcome: "ok",
        });
      }
      // SABnzbd history delete is idempotent: Sonarr/Radarr treat 404 on duplicate cleanup as a client failure.
      return NextResponse.json({ status: true });
    } catch (error) {
      // Preserve shipped external SAB 409 contract on mutating history delete errors.
      if (error instanceof UnsafeDownloadPathError || error instanceof InvalidDownloadInputError) {
        return sabError(error.message, 409);
      }
      throw error;
    }
  }

  try {
    const result = await retryDownload(value);
    if (result) {
      recordActivity({ category: "download", type: "sab.retry", target: value, outcome: "ok" });
      return NextResponse.json({ status: true, nzo_id: result.id });
    }
    return sabError("Item not found", 404);
  } catch (error) {
    // Preserve shipped external SAB 409 contract on mutating history retry errors.
    if (error instanceof InvalidDownloadInputError || error instanceof JobSpecError) {
      return sabError(error.message, 409);
    }
    throw error;
  }
}

/** Both shipped SAB URLs share status, mutation and redacted failure contracts. */
export async function GET(request: NextRequest) {
  try {
    const response = await getResponse(request);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    return mapSabGetError(error, request.nextUrl.searchParams.get("mode"));
  }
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
  if (isMutatingSabGet(mode, name) && checkCsrfOrigin(request, { includeGet: true })) {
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

    case "config":
      return name === "set_speedlimit" || name === "speedlimit"
        ? handleSetSpeedLimit(value)
        : sabError("Unsupported config action", 400);

    case "get_cats":
      return NextResponse.json(await boundedRead(getCategoriesResponse));

    case "fullstatus":
    case "status":
    case "qstatus":
      return NextResponse.json(await boundedRead(getFullStatus));

    case "pause":
      if (!writesEnabled()) return sabError("Maintenance: writes disabled", 503);
      await pauseQueueItems(null);
      recordActivity({ category: "download", type: "sab.pause", target: "queue", outcome: "ok" });
      return NextResponse.json({ status: true });

    case "resume":
      if (!writesEnabled()) return sabError("Maintenance: writes disabled", 503);
      await resumeQueueItems(null);
      recordActivity({ category: "download", type: "sab.resume", target: "queue", outcome: "ok" });
      return NextResponse.json({ status: true });

    case "addurl": {
      const cat = searchParams.get("cat") || "default";
      const key = parseEnqueueKey(request.headers.get(ENQUEUE_KEY_HEADER));
      return handleAddUrl(
        request,
        name,
        cat,
        searchParams.get("nzbname"),
        searchParams.get("priority"),
        key
      );
    }

    case "queue": {
      if (name) return handleQueueMutation(name, value, value2, delFiles);
      const options = parseDownloadRead(searchParams, "queue");
      return NextResponse.json({ queue: await boundedRead(() => getQueue(options)) });
    }

    case "history": {
      if (name && !writesEnabled()) return sabError("Maintenance: writes disabled", 503);
      if (name === "delete" || name === "retry") {
        if (!value) return sabError("Missing item id", 400);
        return handleHistoryAction(name, value, delFiles);
      }
      const options = parseDownloadRead(searchParams, "history");
      return NextResponse.json({ history: await boundedRead(() => getHistory(options)) });
    }

    default:
      return sabError("Invalid mode", 400);
  }
}

export async function POST(request: NextRequest) {
  const response = await handlePost(request);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

async function handlePost(request: NextRequest): Promise<NextResponse> {
  if (checkCsrfOrigin(request)) {
    return sabError("Cross-origin request blocked", 403);
  }
  if (!writesEnabled()) {
    return sabError("Maintenance: writes disabled", 503);
  }

  const searchParams = request.nextUrl.searchParams;
  let categoryForLog = "default";

  try {
    const {
      mode,
      mergedApiKey,
      cat,
      nzbName,
      rawPriority,
      enqueueKey: key,
      fields,
      nzbContent,
    } = await parseSabPostParams(request);
    categoryForLog = cat;

    // Optional secret API-key guard accepting query `apikey`, form `apikey`, or `X-Api-Key`.
    const auth = await boundedRead(() => verifyApiKey(request, { formApiKey: mergedApiKey }));
    if (!auth.ok) {
      return auth.reason === "misconfigured"
        ? sabError("API key configuration unavailable", 503)
        : sabError("API Key Incorrect", 401);
    }

    if (mode === "addurl") {
      return await handleAddUrl(
        request,
        resolveSabParameter(searchParams, fields, "name"),
        cat,
        nzbName,
        rawPriority,
        key
      );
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
      return name === "set_speedlimit" || name === "speedlimit"
        ? await handleSetSpeedLimit(value)
        : sabError("Unsupported config action", 400);
    }

    if (mode !== "addfile") return sabError("Invalid mode", 400);
    if (!nzbContent) return sabError("Empty NZB body", 400);

    const parsed = parseNzbContent(nzbContent);
    if (!parsed) return sabError("Invalid NZB format", 400);

    const { title: parsedTitle, url, mediaExpectations, sizeBytes } = parsed;
    const finalTitle = nzbName?.trim() ? nzbName.trim() : parsedTitle;
    const { priority, pause } = normalizeSabPriority(rawPriority);
    const enqueueOptions =
      priority !== 0 || pause || sizeBytes !== undefined
        ? {
            priority,
            paused: pause,
            ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          }
        : undefined;
    const queueItem = await addToQueue(
      url,
      finalTitle,
      cat,
      mediaExpectations,
      key,
      enqueueOptions
    );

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
    return mapSabPostError(error, categoryForLog);
  }
}
