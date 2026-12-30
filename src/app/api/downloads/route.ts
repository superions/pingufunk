import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { prisma } from "@/lib/db";
import { boundedRead } from "@/lib/errors";
import { recordActivity } from "@/lib/activity-log";
import { writesEnabled } from "@/lib/write-gate";
import { parseDownloadRead } from "@/lib/download-read";
import { validateReleaseTitle } from "@/lib/download-paths";
import { ENQUEUE_KEY_HEADER, parseEnqueueKey } from "@/lib/enqueue-request";
import { getSetting } from "@/lib/settings";
import { configuredSetting } from "@/lib/settings-schema";
import { parseNzbContent } from "@/protocol/nzb-release";
import { downloadWorkerFamily, TRANSPORT_REGISTRY } from "@/transports/dispatch";
import type { JobTransport } from "@/types/provider";
import {
  addToQueue,
  changeQueueCategory,
  deleteHistoryItemsDetailed,
  deleteQueueItems,
  getAvailableCategories,
  getHistory,
  getQueue,
  pauseQueueItems,
  reorderQueueItem,
  resumeQueueItems,
  retryDownload,
  retryFailedDownloads,
  setDownloadSpeedLimit,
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
    z
      .object({
        action: z.literal("reorder"),
        id: idSchema,
        targetIndex: z.number().int().min(0).max(10_000).optional(),
        targetId: idSchema.optional(),
      })
      .refine((v) => v.targetIndex !== undefined || v.targetId !== undefined, {
        message: "Zielposition (targetIndex oder targetId) erforderlich",
      }),
    z.object({
      action: z.literal("speedlimit"),
      value: z.string().trim().min(1).max(32),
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
export const GET = withApiHandler(
  {
    scope: "Downloads",
    errorMessage: "Downloads konnten nicht geladen werden.",
    errorStatus: 503,
  },
  async ({ request }) => {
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
    const [detailRows, laneLimitEntries] = await Promise.all([
      boundedRead(() =>
        prisma.download.findMany({
          where: {
            OR: [
              ...(queueIds.length > 0 ? [{ id: { in: queueIds } }] : []),
              { status: { in: ["downloading", "converting"] } },
            ],
          },
          select: {
            id: true,
            priority: true,
            status: true,
            url: true,
            mediaExpectations: true,
          },
        })
      ),
      Promise.all(
        Object.values(TRANSPORT_REGISTRY).map(async (descriptor) => {
          const raw = await getSetting(descriptor.parallelSettingKey).catch(() => null);
          return [
            descriptor.id,
            Number(configuredSetting(descriptor.parallelSettingKey, raw)),
          ] as const;
        })
      ),
    ]);
    const priorityById = Object.fromEntries(detailRows.map((row) => [row.id, row.priority]));
    const activeByLane: Record<JobTransport, number> = { mp4: 0, hls: 0, youtube: 0 };
    for (const row of detailRows) {
      if (row.status === "downloading" || row.status === "converting") {
        const family = downloadWorkerFamily(row.url, row.mediaExpectations ?? null);
        activeByLane[family]++;
      }
    }
    const limitByLane = Object.fromEntries(laneLimitEntries) as Record<JobTransport, number>;
    const lanes: Record<JobTransport, { active: number; limit: number }> = {
      mp4: { active: activeByLane.mp4, limit: limitByLane.mp4 },
      hls: { active: activeByLane.hls, limit: limitByLane.hls },
      youtube: { active: activeByLane.youtube, limit: limitByLane.youtube },
    };

    return NextResponse.json({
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
      lanes,
      speedlimit: queue.speedlimit ?? "0",
      speedlimit_abs: queue.speedlimit_abs ?? "0",
      writesEnabled: writesEnabled(),
    });
  }
);

export const POST = withApiHandler(
  {
    scope: "Downloads",
    csrf: true,
    requireWrites: true,
    bodySchema: uiDownloadActionSchema,
    invalidBodyMessage: "Ungültiger JSON-Body",
    errorMessage: "Download-Aktion fehlgeschlagen",
    includeStatusFalse: true,
  },
  async ({ request, body: payload }) => {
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
        const queueItem = release.sizeBytes
          ? await addToQueue(
              release.url,
              release.title,
              payload.category,
              release.mediaExpectations,
              enqueueKey,
              { sizeBytes: release.sizeBytes }
            )
          : await addToQueue(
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

      case "reorder": {
        const target = payload.targetIndex !== undefined ? payload.targetIndex : payload.targetId!;
        const ok = await reorderQueueItem(payload.id, target);
        if (!ok) {
          return NextResponse.json(
            { status: false, error: "Download nicht gefunden" },
            { status: 404 }
          );
        }
        recordActivity({
          category: "download",
          type: "ui.queue.reorder",
          target: `${payload.id} -> ${target}`,
          outcome: "ok",
        });
        return NextResponse.json({ status: true });
      }

      case "speedlimit": {
        const updated = await setDownloadSpeedLimit(payload.value);
        if (!updated) {
          return NextResponse.json(
            { status: false, error: "Ungültiges Bandbreitenlimit" },
            { status: 400 }
          );
        }
        recordActivity({
          category: "download",
          type: "ui.speedlimit",
          target: updated.kbps > 0 ? `${updated.kbps} KB/s` : "unlimited",
          outcome: "ok",
        });
        return NextResponse.json({
          status: true,
          speedlimit: String(updated.kbps),
          speedlimit_abs: String(updated.bytesPerSec),
        });
      }
    }
  }
);
