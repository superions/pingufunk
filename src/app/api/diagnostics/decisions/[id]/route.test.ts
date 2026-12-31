import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { recordDecision, withDecisionDiagnostics } from "@/lib/decision-diagnostics-runtime";
import { GET } from "./route";

describe("GET /api/diagnostics/decisions/[id] (R7.1)", () => {
  it("retrieves the exact redacted DecisionReport by its X-Pingufunk-Diagnostic-Id correlation UUID", async () => {
    const { report } = await withDecisionDiagnostics(async () => {
      recordDecision("identity", "coordinate_conflict", "proven", 2);
      return true;
    });

    const res = await GET(
      new NextRequest(`http://localhost:6767/api/diagnostics/decisions/${report.correlationId}`),
      { params: Promise.resolve({ id: report.correlationId }) }
    );
    const body = (await res.json()) as { report: typeof report };

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(body.report.correlationId).toBe(report.correlationId);
    expect(body.report.state).toBe("recorded");
    expect(body.report.events).toEqual([
      { stage: "identity", reason: "coordinate_conflict", evidence: "proven", count: 2 },
    ]);
  });

  it("returns 400 for malformed IDs and 404 for unknown UUIDs", async () => {
    const badRes = await GET(
      new NextRequest("http://localhost:6767/api/diagnostics/decisions/not-a-uuid"),
      { params: Promise.resolve({ id: "not-a-uuid" }) }
    );
    expect(badRes.status).toBe(400);

    const missingId = "00000000-0000-4000-8000-000000000000";
    const missingRes = await GET(
      new NextRequest(`http://localhost:6767/api/diagnostics/decisions/${missingId}`),
      { params: Promise.resolve({ id: missingId }) }
    );
    expect(missingRes.status).toBe(404);
  });
});
