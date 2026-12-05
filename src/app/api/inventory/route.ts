import { NextRequest, NextResponse } from "next/server";
import { computeInventoryAvailability } from "@/orchestration/availability";
import { describeError, logger } from "@/lib/logger";

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const rawType = searchParams.get("type");
  const rawAvailability = searchParams.get("availability");
  const rawExpiring = searchParams.get("expiringWithinDays");

  const type = rawType === "series" || rawType === "movies" || rawType === "all" ? rawType : "all";
  const availability =
    rawAvailability === "available" || rawAvailability === "not_found" || rawAvailability === "all"
      ? rawAvailability
      : "all";

  let expiringWithinDays: number | undefined;
  if (rawExpiring !== null && rawExpiring.trim() !== "") {
    if (!/^\d{1,2}$/.test(rawExpiring.trim())) {
      return NextResponse.json(
        { error: "Ungültiger Parameter expiringWithinDays (erwartet Ganzzahl 1..90)" },
        { status: 400 }
      );
    }
    const parsed = Number.parseInt(rawExpiring.trim(), 10);
    if (parsed < 1 || parsed > 90) {
      return NextResponse.json(
        { error: "Ungültiger Parameter expiringWithinDays (erwartet Ganzzahl 1..90)" },
        { status: 400 }
      );
    }
    expiringWithinDays = parsed;
  }

  try {
    const data = await computeInventoryAvailability({ type, availability, expiringWithinDays });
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
