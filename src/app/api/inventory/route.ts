import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { listArrMovieSnapshots, listArrSeriesSnapshots } from "@/inventory/store";
import { computeInventoryAvailability } from "@/orchestration/availability";

export const GET = withApiHandler(
  {
    scope: "Inventory",
    errorMessage: "Bestands-Verfügbarkeit konnte nicht geladen werden",
  },
  async ({ request }) => {
    const { searchParams } = new URL(request.url);
    const mode = searchParams.get("mode");

    // Lightweight target list for the `/logs` Match-Debugger dropdown without triggering
    // full catalogue + SourceEnrichment availability queries across the entire library.
    if (mode !== null && mode !== "" && mode !== "targets") {
      return NextResponse.json(
        { error: 'Ungültiger Parameter mode (erwartet "targets")' },
        { status: 400 }
      );
    }
    if (mode === "targets") {
      const [series, movies] = await Promise.all([
        listArrSeriesSnapshots({ monitoredOnly: true, includeEpisodes: false }),
        listArrMovieSnapshots({ monitoredOnly: true }),
      ]);
      return NextResponse.json({
        series: series.map((s) => ({ tvdbId: s.tvdbId, title: s.title })),
        movies: movies.map((m) => ({ tmdbId: m.tmdbId, title: m.title, year: m.year })),
      });
    }

    const rawType = searchParams.get("type");
    const rawAvailability = searchParams.get("availability");
    const rawExpiring = searchParams.get("expiringWithinDays");

    const type =
      rawType === "series" || rawType === "movies" || rawType === "all" ? rawType : "all";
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
