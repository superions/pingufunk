import { NextRequest, NextResponse } from "next/server";
import { recordActivity } from "@/lib/activity-log";
import {
  InvalidDownloadInputError,
  UnsafeDownloadPathError,
  validateReleaseTitle,
} from "@/lib/download-paths";
import { JobSpecError } from "@/lib/job-spec";
import { writesEnabled } from "@/lib/write-gate";
import { getReleaseSigningKey } from "@/lib/release-signing-key";
import { parseNzbContent } from "@/protocol/nzb-release";
import {
  addToQueue,
  changeQueueCategory,
  clearSabWarnings,
  deleteHistoryItems,
  deleteQueueItems,
  getSabWarnings,
  normalizeSabPriority,
  pauseQueueForMinutes,
  pauseQueueItems,
  reorderQueueItem,
  resumeQueueItems,
  retryDownload,
  setDownloadSpeedLimit,
  setQueuePriority,
} from "@/downloads/download";
import {
  parseSabHistoryIdList,
  parseSabIdList,
  resolveInternalAddUrl,
  sabError,
} from "./sab-request-parsers";

function recordSabActivity(type: string, target: string): void {
  recordActivity({ category: "download", type, target, outcome: "ok" });
}

export async function handleSabAddUrl(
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
  const signingKey = await getReleaseSigningKey();
  const release = resolveInternalAddUrl(rawUrl, request, signingKey);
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
      ...(release.sizeBytes ? { sizeBytes: release.sizeBytes } : {}),
      deduplicateSab: true,
    }
  );
  recordSabActivity("sab.addurl", title);
  return NextResponse.json({ status: true, nzo_ids: [queueItem.id] });
}

export async function handleSabAddFile(
  nzbContent: string | null,
  cat: string,
  nzbName: string | null,
  rawPriority: string | null,
  enqueueKey: string | undefined
): Promise<NextResponse> {
  if (!nzbContent) return sabError("Empty NZB body", 400);

  const parsed = parseNzbContent(nzbContent);
  if (!parsed) return sabError("Invalid NZB format", 400);

  const { title: parsedTitle, url, mediaExpectations, sizeBytes } = parsed;
  const finalTitle = nzbName?.trim() ? nzbName.trim() : parsedTitle;
  const { priority, pause } = normalizeSabPriority(rawPriority);
  const queueItem = await addToQueue(url, finalTitle, cat, mediaExpectations, enqueueKey, {
    priority,
    paused: pause,
    ...(sizeBytes ? { sizeBytes } : {}),
    deduplicateSab: true,
  });

  recordSabActivity("sab.addfile", finalTitle);
  return NextResponse.json({
    status: true,
    nzo_ids: [queueItem.id],
  });
}

export async function handleSabQueueMutation(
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

export async function handleSabSetSpeedLimit(rawValue: string | null): Promise<NextResponse> {
  if (!writesEnabled()) {
    return sabError("Maintenance: writes disabled", 503);
  }
  const updated = await setDownloadSpeedLimit(rawValue);
  if (!updated) {
    return sabError("Invalid speedlimit value", 400);
  }
  recordSabActivity("sab.speedlimit", updated.kbps > 0 ? `${updated.kbps} KB/s` : "unlimited");
  return NextResponse.json({
    status: true,
    speedlimit: String(updated.kbps),
    speedlimit_abs: String(updated.bytesPerSec),
  });
}

export async function handleSabSetPause(rawValue: string | null): Promise<NextResponse> {
  if (!writesEnabled()) {
    return sabError("Maintenance: writes disabled", 503);
  }
  const trimmed = rawValue?.trim() ?? "";
  if (!/^\d{1,4}$/.test(trimmed)) {
    return sabError("Invalid pause duration", 400);
  }
  const minutes = Number(trimmed);
  if (!Number.isSafeInteger(minutes) || minutes < 0 || minutes > 1440) {
    return sabError("Invalid pause duration", 400);
  }
  await pauseQueueForMinutes(minutes);
  recordSabActivity("sab.set_pause", minutes === 0 ? "resume" : `${minutes}m`);
  return NextResponse.json({ status: true });
}

export async function handleSabSwitch(
  value: string | null,
  value2: string | null
): Promise<NextResponse> {
  if (!writesEnabled()) {
    return sabError("Maintenance: writes disabled", 503);
  }
  const ids = parseSabIdList(value);
  if (!ids || ids === "all" || ids.length !== 1 || !value2?.trim()) {
    return sabError("Missing switch parameters", 400);
  }
  const ok = await reorderQueueItem(ids[0], value2.trim());
  if (!ok) {
    return sabError("Item not found", 404);
  }
  recordSabActivity("sab.switch", `${ids[0]}->${value2.trim()}`);
  return NextResponse.json({ status: true });
}

export async function handleSabWarnings(name: string | null): Promise<NextResponse> {
  if (name === "clear") {
    if (!writesEnabled()) return sabError("Maintenance: writes disabled", 503);
    clearSabWarnings();
    recordSabActivity("sab.warnings.clear", "warnings");
    return NextResponse.json({ status: true });
  }
  return NextResponse.json({ warnings: getSabWarnings() });
}

export async function handleSabHistoryAction(
  name: string,
  value: string,
  delFiles: boolean
): Promise<NextResponse> {
  if (name === "delete") {
    try {
      const ids = parseSabHistoryIdList(value);
      if (!ids) return sabError("Invalid item id", 400);
      const deleted = await deleteHistoryItems(ids, delFiles);
      if (deleted > 0 || typeof ids === "string") {
        recordSabActivity("sab.delete", typeof ids === "string" ? ids : ids.join(","));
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
      recordSabActivity("sab.retry", value);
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
