import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { readDecisionReport } from "@/lib/decision-diagnostics-runtime";

const UUID_RE = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

/**
 * Retrieve a bounded, redacted in-process `DecisionReport` by its `X-Pingufunk-Diagnostic-Id`
 * UUID (UI-auth protected by `src/proxy.ts`, 5-minute TTL, zero search text or secret leakage).
 */
export const GET = withApiHandler<{ params: Promise<{ id: string }> }>(
  {
    scope: "DiagnosticsDecisionLookup",
    errorMessage: "Diagnosebericht konnte nicht abgerufen werden.",
  },
  async ({ context }) => {
    const { id } = await context.params;
    const normalized = id.trim().toLowerCase();
    if (!UUID_RE.test(normalized)) {
      return NextResponse.json(
        { error: "Ungültige Diagnose-ID (erwartet wird eine UUID)." },
        { status: 400 }
      );
    }

    const report = readDecisionReport(normalized);
    if (!report) {
      return NextResponse.json(
        { error: "Diagnosebericht nicht gefunden oder abgelaufen (TTL: 5 Minuten)." },
        { status: 404 }
      );
    }

    return NextResponse.json({ report });
  }
);
