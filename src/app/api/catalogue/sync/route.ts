import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { getCatalogueSyncStatus, syncLocalCatalogue } from "@/catalogue/sync";
import { describeError, logger } from "@/lib/logger";

export const GET = withApiHandler(
  { scope: "Catalogue", errorMessage: "Katalog-Status nicht verfügbar" },
  async () => NextResponse.json(await getCatalogueSyncStatus())
);

export const POST = withApiHandler(
  {
    scope: "Catalogue",
    csrf: true,
    requireWrites: true,
    maintenanceMessage: "Schreibzugriffe sind im Wartungsmodus deaktiviert",
  },
  async ({ request }) => {
    let mode: "auto" | "full" | "diff" = "auto";
    let force = false;
    try {
      const body = (await request.json().catch(() => ({}))) as { mode?: unknown; force?: unknown };
      if (body.mode === "full" || body.mode === "diff" || body.mode === "auto") {
        mode = body.mode;
      }
      if (body.force === true) {
        force = true;
      }
    } catch {
      /* Use default mode. */
    }
    try {
      const result = await syncLocalCatalogue({ mode, ...(force ? { force: true } : {}) });
      const status = await getCatalogueSyncStatus();
      return NextResponse.json({ result, status });
    } catch (error) {
      logger.warn("Catalogue", "Manual catalogue sync failed", { ...describeError(error) });
      const status = await getCatalogueSyncStatus().catch(() => null);
      return NextResponse.json(
        { error: "Katalog-Aktualisierung fehlgeschlagen", status },
        { status: 502 }
      );
    }
  }
);
