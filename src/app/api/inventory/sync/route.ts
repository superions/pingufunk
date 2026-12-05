import { NextRequest, NextResponse } from "next/server";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { writesEnabled } from "@/lib/write-gate";
import { getInventorySyncStatus, syncArrInventory } from "@/inventory/sync";
import { describeError, logger } from "@/lib/logger";

export async function GET() {
  try {
    const status = await getInventorySyncStatus();
    return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logger.error("Inventory", "Failed to read inventory sync status", { ...describeError(error) });
    return NextResponse.json({ error: "Inventory status unavailable" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;
  if (!writesEnabled()) {
    return NextResponse.json({ error: "Maintenance: writes disabled" }, { status: 503 });
  }
  try {
    const status = await syncArrInventory();
    return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logger.error("Inventory", "Manual inventory sync failed", { ...describeError(error) });
    return NextResponse.json({ error: "Inventory sync failed" }, { status: 500 });
  }
}
