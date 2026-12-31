import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { writesEnabled } from "@/lib/write-gate";
import { listInventoryTargets } from "@/inventory/store";
import {
  computeInventoryAvailability,
  type AvailabilityEnqueueCandidate,
} from "@/orchestration/availability";
import { createUiNzbDownloads, uiNzbFingerprints } from "@/protocol/ui-nzb";
import type { ApiResultItem, UiNzbDownloads } from "@/types";

function buildBestEnqueueCandidate(item: ApiResultItem): AvailabilityEnqueueCandidate | null {
  const nzbDownloads = createUiNzbDownloads(item);
  const fingerprints = uiNzbFingerprints(nzbDownloads);
  const keys = Object.keys(nzbDownloads) as Array<keyof UiNzbDownloads>;
  for (const key of keys) {
    const nzb = nzbDownloads[key];
    const fingerprint = fingerprints[key];
    if (nzb && fingerprint) {
      return {
        nzb,
        fingerprint,
        quality: String(key),
        title: item.title,
        channel: item.channel,
      };
    }
  }
  return null;
}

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
    const rawCutoffUnmet = searchParams.get("cutoffUnmet");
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
    const cutoffUnmet = rawCutoffUnmet === "true" || rawCutoffUnmet === "1";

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

    const data = await computeInventoryAvailability({
      type,
      availability,
      cutoffUnmet,
      expiringWithinDays,
      buildEnqueue: buildBestEnqueueCandidate,
    });
    return NextResponse.json({ ...data, writesEnabled: writesEnabled() });
  }
);
