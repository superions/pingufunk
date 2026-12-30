import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { listInventoryTargets } from "@/inventory/store";
import { computeInventoryAvailability } from "@/orchestration/availability";

export const GET = withApiHandler(
  {
    scope: "Inventory",
    errorMessage: "Bestands-Verfügbarkeit konnte nicht geladen werden",
  },
  async ({ request }) => {
    const { searchParams } = new URL(request.url);
    const rawMode = searchParams.get("mode");
    const rawType = searchParams.get("type");
    const rawAvailability = searchParams.get("availability");
    const rawExpiring = searchParams.get("expiringWithinDays");

    if (rawMode !== null && rawMode !== "" && rawMode !== "full" && rawMode !== "targets") {
      return NextResponse.json(
        { error: "Ungültiger Parameter mode (erwartet full oder targets)" },
        { status: 400 }
      );
    }

    const type =
      rawType === "series" || rawType === "movies" || rawType === "all" ? rawType : "all";

    // Lightweight target index for MatchDebugger & /rulesets autocomplete (0 catalogue/enrichment queries).
    if (rawMode === "targets") {
      const targets = await listInventoryTargets({ type });
      return NextResponse.json(targets);
    }

    const availability =
      rawAvailability === "available" ||
      rawAvailability === "match_blocked" ||
      rawAvailability === "not_found" ||
      rawAvailability === "all"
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

    const data = await computeInventoryAvailability({ type, availability, expiringWithinDays });
    return NextResponse.json(data);
  }
);
