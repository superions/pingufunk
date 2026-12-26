import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { writesEnabled } from "@/lib/write-gate";
import { recordActivity } from "@/lib/activity-log";
import {
  deleteOrphanFiles,
  normalizeOrphanRelativePath,
  scanOrphanFiles,
} from "@/server/orphan-scanner";

export const dynamic = "force-dynamic";

const orphanDeleteBodySchema = z.object({
  items: z
    .array(
      z
        .object({
          scope: z.enum(["complete", "temp"]),
          relativePath: z.string().min(1).max(512),
        })
        .superRefine((item, ctx) => {
          if (!normalizeOrphanRelativePath(item.scope, item.relativePath)) {
            ctx.addIssue({
              code: "custom",
              path: ["relativePath"],
              message: "Ungültiger relativer Dateipfad",
            });
          }
        })
    )
    .min(1)
    .max(50),
});

export const GET = withApiHandler(
  { scope: "System", errorMessage: "Prüfung auf verwaiste Dateien fehlgeschlagen." },
  async () => {
    const result = await scanOrphanFiles();
    return NextResponse.json({ ...result, writesEnabled: writesEnabled() });
  }
);

export const POST = withApiHandler(
  {
    scope: "System",
    csrf: true,
    requireWrites: true,
    bodySchema: orphanDeleteBodySchema,
    invalidBodyMessage: "Ungültiger JSON-Body",
    errorMessage: "Verwaiste Dateien konnten nicht gelöscht werden.",
    includeStatusFalse: true,
  },
  async ({ body }) => {
    const result = await deleteOrphanFiles(body.items);
    recordActivity({
      category: "download",
      type: "orphans.delete",
      target: `deleted=${result.deleted},skipped=${result.skipped}`,
      outcome: "ok",
    });
    return NextResponse.json({ status: true, ...result });
  }
);
