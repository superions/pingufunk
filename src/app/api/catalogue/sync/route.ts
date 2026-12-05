import { NextRequest, NextResponse } from "next/server";
import { getCatalogueSyncStatus, syncLocalCatalogue } from "@/catalogue/sync";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { writesEnabled } from "@/lib/write-gate";
import { describeError, logger } from "@/lib/logger";

export async function GET() {
  try {
    const status = await getCatalogueSyncStatus();
    return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logger.warn("Catalogue", "Failed to read catalogue status", { ...describeError(error) });
    return NextResponse.json({ error: "Katalog-Status nicht verfügbar" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;
  if (!writesEnabled()) {
    return NextResponse.json(
      { error: "Schreibzugriffe sind im Wartungsmodus deaktiviert" },
      { status: 503 }
    );
  }
  let mode: "auto" | "full" | "diff" = "auto";
  try {
    const body = (await request.json().catch(() => ({}))) as { mode?: unknown };
    if (body.mode === "full" || body.mode === "diff" || body.mode === "auto") {
      mode = body.mode;
    }
  } catch {
    /* Use default mode. */
  }
  try {
    const result = await syncLocalCatalogue({ mode });
    const status = await getCatalogueSyncStatus();
    return NextResponse.json({ result, status }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logger.warn("Catalogue", "Manual catalogue sync failed", { ...describeError(error) });
    const status = await getCatalogueSyncStatus().catch(() => null);
    return NextResponse.json(
      { error: "Katalog-Aktualisierung fehlgeschlagen", status },
      { status: 502 }
    );
  }
}
