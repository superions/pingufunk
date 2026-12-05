import { NextRequest, NextResponse } from "next/server";
import { computeInventoryAvailability } from "@/inventory/availability";
import { describeError, logger } from "@/lib/logger";

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const rawType = searchParams.get("type");
  const rawAvailability = searchParams.get("availability");

  const type = rawType === "series" || rawType === "movies" || rawType === "all" ? rawType : "all";
  const availability =
    rawAvailability === "available" || rawAvailability === "not_found" || rawAvailability === "all"
      ? rawAvailability
      : "all";

  try {
    const data = await computeInventoryAvailability({ type, availability });
    return NextResponse.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logger.warn("Inventory", "Failed to compute inventory availability", {
      ...describeError(error),
    });
    return NextResponse.json(
      { error: "Bestands-Verfügbarkeit konnte nicht geladen werden" },
      { status: 500 }
    );
  }
}
