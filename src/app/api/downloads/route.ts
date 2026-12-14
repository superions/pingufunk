import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { prisma } from "@/lib/db";
import { describeError, logger } from "@/lib/logger";
import { recordActivity } from "@/lib/activity-log";
import { writesEnabled } from "@/lib/write-gate";
import { DownloadReadError, parseDownloadRead } from "@/lib/download-read";
import {
  InvalidDownloadInputError,
  UnsafeDownloadPathError,
  validateReleaseTitle,
} from "@/lib/download-paths";
import { JobSpecError } from "@/lib/job-spec";
import { SourceAdmissionError } from "@/lib/source-admission";
import {
  ENQUEUE_KEY_HEADER,
  EnqueueConflictError,
  EnqueueRequestError,
  parseEnqueueKey,
} from "@/lib/enqueue-request";
import { parseNzbContent } from "@/protocol/nzb-release";
import {
  addToQueue,
  changeQueueCategory,
  deleteHistoryItemsDetailed,
  deleteQueueItems,
  getAvailableCategories,
  getHistory,
  getQueue,
  pauseQueueItems,
  resumeQueueItems,
  retryDownload,
  retryFailedDownloads,
  setQueuePriority,
} from "@/downloads/download";

export const dynamic = "force-dynamic";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const idSchema = z.string().trim().regex(ID_PATTERN, "Ungültige Download-ID");
const idListSchema = z.array(idSchema).min(1).max(100);

const historyBulkFilterSchema = z.enum(["all", "completed", "failed"]);

const uiDownloadActionSchema = z.union([
  z.discriminatedUnion("action", [
    z.object({
      action: z.literal("pause"),
      ids: z.union([z.literal("all"), idListSchema]).optional(),
    }),
    z.object({
      action: z.literal("resume"),
      ids: z.union([z.literal("all"), idListSchema]).optional(),
    }),
    z.object({
      action: z.literal("priority"),
      ids: idListSchema,
      priority: z.union([z.literal(-1), z.literal(0), z.literal(1), z.literal(2)]),
    }),
    z.object({
      action: z.literal("change_cat"),
      ids: idListSchema,
      category: z.string().trim().min(1).max(96),
    }),
    z.object({
      action: z.literal("retry"),
      id: idSchema,
    }),
    z.object({
      action: z.literal("retry_failed"),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    z.object({
      action: z.literal("enqueue"),
      category: z.string().trim().min(1).max(96).default("default"),
      nzb: z
        .string()
        .min(1)
        .max(256 * 1024),
    }),
  ]),
  z.object({
    action: z.literal("delete"),
    target: z.literal("queue"),
    ids: idListSchema,
    delFiles: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("delete"),
    target: z.literal("history"),
    ids: z.union([idListSchema, historyBulkFilterSchema]),
    delFiles: z.boolean().optional(),
  }),
]);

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

function buildReadParams(
  source: URLSearchParams,
  startKey: "queueStart" | "historyStart",
  limitKey: "queueLimit" | "historyLimit",
  includeStatus: boolean
): URLSearchParams {
  const params = new URLSearchParams();
  const start = source.get(startKey);
  const limit = source.get(limitKey);
  const search = source.get("search");
  const category = source.get("category");
  const status = includeStatus ? source.get("status") : null;
  if (start !== null) params.set("start", start);
  if (limit !== null) params.set("limit", limit);
  if (search !== null) params.set("search", search);
  if (category !== null) params.set("category", category);
  if (status !== null) params.set("status", status);
  return params;
}

/**
 * Dedicated internal Web-UI download endpoint.
 * Intentionally decoupled from `PINGUFUNK_API_KEY` (which protects the external
 * Sonarr/Radarr SAB adapter `/api` and `/api/download` and must never enter the browser).
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const searchParams = request.nextUrl.searchParams;
    const queueRead = parseDownloadRead(
      buildReadParams(searchParams, "queueStart", "queueLimit", false),
      "queue"
    );
    const historyRead = parseDownloadRead(
      buildReadParams(searchParams, "historyStart", "historyLimit", true),
      "history"
    );

    const [queue, history, categories, completedCount, failedCount] = await boundedRead(() =>
      Promise.all([
        getQueue(queueRead),
        getHistory(historyRead),
        getAvailableCategories(),
        prisma.download.count({ where: { status: "completed" } }),
        prisma.download.count({ where: { status: "failed" } }),
      ])
    );

    const queueIds = queue.slots.map((slot) => slot.nzo_id);
    const priorityRows =
      queueIds.length > 0
        ? await boundedRead(() =>
            prisma.download.findMany({
              where: { id: { in: queueIds } },
              select: { id: true, priority: true },
            })
          )
        : [];
    const priorityById = Object.fromEntries(priorityRows.map((row) => [row.id, row.priority]));

    return NextResponse.json(
      {
        queue: {
          ...queue,
          slots: queue.slots.map((slot) => ({
            ...slot,
            priorityValue: priorityById[slot.nzo_id] ?? 0,
          })),
        },
        history,
        historyCounts: {
          completed: completedCount,
          failed: failedCount,
        },
        categories,
        writesEnabled: writesEnabled(),
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    if (error instanceof DownloadReadError) {
      return NextResponse.json(
        { error: error.message },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    logger.error("Downloads", "UI downloads GET error", { ...describeError(error) });
    return NextResponse.json(
      { error: "Downloads konnten nicht geladen werden." },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;

  if (!writesEnabled()) {
    return NextResponse.json(
      {
        status: false,
        error:
          "Wartungsmodus aktiv: Schreibvorgänge sind deaktiviert (PINGUFUNK_WRITES_ENABLED=0).",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ status: false, error: "Ungültiger JSON-Body" }, { status: 400 });
  }

  const parsed = uiDownloadActionSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { status: false, error: parsed.error.issues[0]?.message || "Ungültige Anfrage" },
      { status: 400 }
    );
  }

  const payload = parsed.data;
  try {
    switch (payload.action) {
      case "pause": {
        const ids = !payload.ids || payload.ids === "all" ? null : payload.ids;
        const ok = await pauseQueueItems(ids);
        if (!ok) {
          return NextResponse.json(
            { status: false, error: "Download nicht gefunden" },
            { status: 404 }
          );
        }
        recordActivity({
          category: "download",
          type: "ui.queue.pause",
          target: ids ? ids.join(",") : "all",
          outcome: "ok",
        });
        return NextResponse.json({ status: true });
      }

      case "resume": {
        const ids = !payload.ids || payload.ids === "all" ? null : payload.ids;
        const ok = await resumeQueueItems(ids);
        if (!ok) {
          return NextResponse.json(
            { status: false, error: "Download nicht gefunden" },
            { status: 404 }
          );
        }
        recordActivity({
          category: "download",
          type: "ui.queue.resume",
          target: ids ? ids.join(",") : "all",
          outcome: "ok",
        });
        return NextResponse.json({ status: true });
      }

      case "priority": {
        const ok = await setQueuePriority(payload.ids, String(payload.priority));
        if (!ok) {
          return NextResponse.json(
            { status: false, error: "Download nicht gefunden" },
            { status: 404 }
          );
        }
        recordActivity({
          category: "download",
          type: "ui.queue.priority",
          target: `${payload.ids.join(",")} -> ${payload.priority}`,
          outcome: "ok",
        });
        return NextResponse.json({ status: true });
      }

      case "change_cat": {
        const ok = await changeQueueCategory(payload.ids, payload.category);
        if (!ok) {
          return NextResponse.json(
            { status: false, error: "Download nicht gefunden" },
            { status: 404 }
          );
        }
        recordActivity({
          category: "download",
          type: "ui.queue.change_cat",
          target: `${payload.ids.join(",")} -> ${payload.category}`,
          outcome: "ok",
        });
        return NextResponse.json({ status: true });
      }

      case "delete": {
        const delFiles = payload.delFiles ?? false;
        if (payload.target === "queue") {
          const deleted = await deleteQueueItems(payload.ids, delFiles);
          if (deleted === 0) {
            return NextResponse.json(
              { status: false, error: "Download nicht gefunden" },
              { status: 404 }
            );
          }
          recordActivity({
            category: "download",
            type: "ui.queue.delete",
            target: payload.ids.join(","),
            outcome: "ok",
          });
          return NextResponse.json({ status: true, deleted });
        }

        const isBulkFilter = typeof payload.ids === "string";
        const { deleted, skipped } = await deleteHistoryItemsDetailed(payload.ids, delFiles);
        if (!isBulkFilter && deleted === 0) {
          return NextResponse.json(
            { status: false, error: "Download nicht gefunden" },
            { status: 404 }
          );
        }
        const targetLabel = Array.isArray(payload.ids) ? payload.ids.join(",") : payload.ids;
        recordActivity({
          category: "download",
          type: "ui.history.delete",
          target: delFiles ? `${targetLabel} (delFiles=true)` : targetLabel,
          outcome: "ok",
        });
        return NextResponse.json({ status: true, deleted, skipped });
      }

      case "retry": {
        const retried = await retryDownload(payload.id);
        if (!retried) {
          return NextResponse.json(
            { status: false, error: "Eintrag nicht in der History gefunden" },
            { status: 404 }
          );
        }
        recordActivity({
          category: "download",
          type: "ui.history.retry",
          target: payload.id,
          outcome: "ok",
        });
        return NextResponse.json({ status: true, nzo_ids: [retried.id] });
      }

      case "retry_failed": {
        const result = await retryFailedDownloads(payload.limit ?? 50);
        recordActivity({
          category: "download",
          type: "ui.history.retry_failed",
          target: `retried=${result.retried},skipped=${result.skipped}`,
          outcome: "ok",
        });
        return NextResponse.json({
          status: true,
          retried: result.retried,
          skipped: result.skipped,
          nzo_ids: result.nzo_ids,
        });
      }

      case "enqueue": {
        const rawKey = request.headers.get(ENQUEUE_KEY_HEADER);
        const enqueueKey = rawKey !== null ? parseEnqueueKey(rawKey) : undefined;
        const release = parseNzbContent(payload.nzb);
        if (!release) {
          return NextResponse.json(
            { status: false, error: "Ungültiger NZB-Inhalt" },
            { status: 400 }
          );
        }
        validateReleaseTitle(release.title);
        if (release.mediaExpectations?.programmeBinding) {
          const { validateReleaseSource } = await import("@/downloads/source-enqueue");
          await validateReleaseSource(release.url, release.mediaExpectations);
        }
        const queueItem = await addToQueue(
          release.url,
          release.title,
          payload.category,
          release.mediaExpectations,
          enqueueKey
        );
        recordActivity({
          category: "download",
          type: "ui.enqueue",
          target: release.title,
          outcome: "ok",
        });
        return NextResponse.json({ status: true, nzo_ids: [queueItem.id] });
      }
    }
  } catch (error) {
    if (error instanceof EnqueueConflictError) {
      return NextResponse.json({ status: false, error: error.message }, { status: 409 });
    }
    if (
      error instanceof InvalidDownloadInputError ||
      error instanceof UnsafeDownloadPathError ||
      error instanceof JobSpecError ||
      error instanceof SourceAdmissionError ||
      error instanceof EnqueueRequestError
    ) {
      return NextResponse.json({ status: false, error: error.message }, { status: 400 });
    }
    logger.error("Downloads", "UI downloads POST error", { ...describeError(error) });
    return NextResponse.json(
      { status: false, error: "Download-Aktion fehlgeschlagen" },
      { status: 500 }
    );
  }
}
