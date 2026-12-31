import { performance } from "node:perf_hooks";
import { NextRequest, NextResponse } from "next/server";
import { recordActivity } from "@/lib/activity-log";
import { boundedRead } from "@/lib/errors";
import { observeHttpRequest } from "@/lib/metrics";
import { writesEnabled } from "@/lib/write-gate";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { parseDownloadRead } from "@/lib/download-read";
import { verifyApiKey } from "@/lib/api-key-auth";
import { ENQUEUE_KEY_HEADER, parseEnqueueKey, resolveSabParameter } from "@/lib/enqueue-request";
import {
  getCategoriesResponse,
  getConfigResponse,
  getFullStatus,
  getHistory,
  getQueue,
  pauseQueueItems,
  resumeQueueItems,
} from "@/downloads/download";
import {
  isMutatingSabGet,
  mapSabGetError,
  mapSabPostError,
  parseSabPostParams,
  sabError,
} from "./sab-request-parsers";
import {
  handleSabAddFile,
  handleSabAddUrl,
  handleSabHistoryAction,
  handleSabQueueMutation,
  handleSabSetPause,
  handleSabSetSpeedLimit,
  handleSabSwitch,
  handleSabWarnings,
} from "./sab-handlers";

function dispatchConfigAction(name: string | null, value: string | null): Promise<NextResponse> {
  if (name === "set_speedlimit" || name === "speedlimit") {
    return handleSabSetSpeedLimit(value);
  }
  if (name === "set_pause") {
    return handleSabSetPause(value);
  }
  return Promise.resolve(sabError("Unsupported config action", 400));
}

/** Both shipped SAB URLs share status, mutation and redacted failure contracts. */
export async function GET(request: NextRequest) {
  const startedAt = performance.now();
  const mode = request.nextUrl.searchParams.get("mode") ?? "unknown";
  let response: NextResponse;
  try {
    response = await getResponse(request);
    response.headers.set("Cache-Control", "no-store");
  } catch (error) {
    response = mapSabGetError(error, request.nextUrl.searchParams.get("mode"));
  }
  observeHttpRequest({
    surface: "sab",
    action: mode,
    status: response.status,
    durationMs: performance.now() - startedAt,
  });
  return response;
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
  if (isMutatingSabGet(mode, name) && (await checkCsrfOrigin(request, { includeGet: true }))) {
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
      return dispatchConfigAction(name, value);

    case "get_cats":
      return NextResponse.json(await boundedRead(getCategoriesResponse));

    case "fullstatus":
    case "status":
    case "qstatus":
      return NextResponse.json(await boundedRead(getFullStatus));

    case "warnings":
      return handleSabWarnings(name);

    case "switch":
      return handleSabSwitch(value, value2);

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
      return handleSabAddUrl(
        request,
        name,
        cat,
        searchParams.get("nzbname"),
        searchParams.get("priority"),
        key
      );
    }

    case "queue": {
      if (name) return handleSabQueueMutation(name, value, value2, delFiles);
      const options = parseDownloadRead(searchParams, "queue");
      return NextResponse.json({ queue: await boundedRead(() => getQueue(options)) });
    }

    case "history": {
      if (name && !writesEnabled()) return sabError("Maintenance: writes disabled", 503);
      if (name === "delete" || name === "retry") {
        if (!value) return sabError("Missing item id", 400);
        return handleSabHistoryAction(name, value, delFiles);
      }
      const options = parseDownloadRead(searchParams, "history");
      return NextResponse.json({ history: await boundedRead(() => getHistory(options)) });
    }

    default:
      return sabError("Invalid mode", 400);
  }
}

export async function POST(request: NextRequest) {
  const startedAt = performance.now();
  const mode = request.nextUrl.searchParams.get("mode") ?? "post";
  const response = await handlePost(request);
  response.headers.set("Cache-Control", "no-store");
  observeHttpRequest({
    surface: "sab",
    action: mode,
    status: response.status,
    durationMs: performance.now() - startedAt,
  });
  return response;
}

async function handlePost(request: NextRequest): Promise<NextResponse> {
  if (await checkCsrfOrigin(request)) {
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

    const name = resolveSabParameter(searchParams, fields, "name");
    const value = resolveSabParameter(searchParams, fields, "value");
    const value2 = resolveSabParameter(searchParams, fields, "value2");
    const delFiles = resolveSabParameter(searchParams, fields, "del_files") === "1";

    switch (mode) {
      case "addurl":
        return await handleSabAddUrl(request, name, cat, nzbName, rawPriority, key);

      case "addfile":
        return await handleSabAddFile(nzbContent, cat, nzbName, rawPriority, key);

      case "pause":
        await pauseQueueItems(null);
        recordActivity({ category: "download", type: "sab.pause", target: "queue", outcome: "ok" });
        return NextResponse.json({ status: true });

      case "resume":
        await resumeQueueItems(null);
        recordActivity({
          category: "download",
          type: "sab.resume",
          target: "queue",
          outcome: "ok",
        });
        return NextResponse.json({ status: true });

      case "config":
        return await dispatchConfigAction(name, value);

      case "switch":
        return await handleSabSwitch(value, value2);

      case "warnings":
        return await handleSabWarnings(name);

      case "queue":
        if (name) return await handleSabQueueMutation(name, value, value2, delFiles);
        return NextResponse.json({
          queue: await boundedRead(() => getQueue(parseDownloadRead(searchParams, "queue"))),
        });

      case "history":
        if (name === "delete" || name === "retry") {
          if (!value) return sabError("Missing item id", 400);
          return await handleSabHistoryAction(name, value, delFiles);
        }
        return NextResponse.json({
          history: await boundedRead(() => getHistory(parseDownloadRead(searchParams, "history"))),
        });

      default:
        return sabError("Invalid mode", 400);
    }
  } catch (error) {
    return mapSabPostError(error, categoryForLog);
  }
}
