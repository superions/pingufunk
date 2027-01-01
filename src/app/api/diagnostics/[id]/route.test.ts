import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { recordDecision, withDecisionDiagnostics } from "@/lib/decision-diagnostics-runtime";
import { GET } from "./route";

describe("GET /api/diagnostics/[id] (Welle 1 P5)", () => {
  it("returns 400 for malformed UUIDs or unexpected query parameters", async () => {
    const invalidIdRes = await GET(new NextRequest("http://localhost/api/diagnostics/not-a-uuid"), {
      params: Promise.resolve({ id: "not-a-uuid" }),
    });
    expect(invalidIdRes.status).toBe(400);
    expect(invalidIdRes.headers.get("cache-control")).toBe("no-store");

    const extraQueryRes = await GET(
      new NextRequest(
        "http://localhost/api/diagnostics/11111111-1111-4111-8111-111111111111?extra=1"
      ),
      { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) }
    );
    expect(extraQueryRes.status).toBe(400);
  });

  it("returns 404 for unknown correlation IDs and 200 with the recorded report for known IDs", async () => {
    const missingRes = await GET(
      new NextRequest("http://localhost/api/diagnostics/22222222-2222-4222-8222-222222222222"),
      { params: Promise.resolve({ id: "22222222-2222-4222-8222-222222222222" }) }
    );
    expect(missingRes.status).toBe(404);
    expect(missingRes.headers.get("cache-control")).toBe("no-store");

    const { report } = await withDecisionDiagnostics(async () => {
      recordDecision("request", "deadline_exceeded", "unavailable", 2);
      return "done";
    });

    const foundRes = await GET(
      new NextRequest(`http://localhost/api/diagnostics/${report.correlationId}`),
      { params: Promise.resolve({ id: report.correlationId }) }
    );
    expect(foundRes.status).toBe(200);
    expect(foundRes.headers.get("cache-control")).toBe("no-store");
    expect(await foundRes.json()).toEqual(report);
  });
});
