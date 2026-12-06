import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { writesEnabled } from "@/lib/write-gate";
import { describeError, logger } from "@/lib/logger";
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

export async function GET(): Promise<NextResponse> {
  try {
    const result = await scanOrphanFiles();
    return NextResponse.json(
      { ...result, writesEnabled: writesEnabled() },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    logger.error("System", "Orphan file scan failed", { ...describeError(error) });
    return NextResponse.json(
      { error: "Prüfung auf verwaiste Dateien fehlgeschlagen." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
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
    return NextResponse.json(
      { status: false, error: "Ungültiger JSON-Body" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const parsed = orphanDeleteBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { status: false, error: parsed.error.issues[0]?.message || "Ungültige Anfrage" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  try {
    const result = await deleteOrphanFiles(parsed.data.items);
    recordActivity({
      category: "download",
      type: "orphans.delete",
      target: `deleted=${result.deleted},skipped=${result.skipped}`,
      outcome: "ok",
    });
    return NextResponse.json(
      { status: true, ...result },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    logger.error("System", "Orphan file deletion failed", { ...describeError(error) });
    return NextResponse.json(
      { status: false, error: "Verwaiste Dateien konnten nicht gelöscht werden." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
