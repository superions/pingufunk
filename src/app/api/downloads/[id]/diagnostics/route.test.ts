import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { getJobDiagnosisMock } = vi.hoisted(() => ({
  getJobDiagnosisMock: vi.fn(),
}));

vi.mock("@/downloads/job-diagnostics", () => ({
  getJobDiagnosis: getJobDiagnosisMock,
}));

import { GET } from "./route";

const VALID_UUID = "11111111-2222-4333-8444-555555555555";

describe("/api/downloads/[id]/diagnostics route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects malformed UUIDs and unexpected query parameters with 400 + no-store", async () => {
    const badIdRes = await GET(
      new NextRequest("http://localhost:3000/api/downloads/not-a-uuid/diagnostics"),
      { params: Promise.resolve({ id: "not-a-uuid" }) }
    );
    expect(badIdRes.status).toBe(400);
    expect(badIdRes.headers.get("cache-control")).toBe("no-store");
    expect(getJobDiagnosisMock).not.toHaveBeenCalled();

    const extraQueryRes = await GET(
      new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics?raw=1`),
      { params: Promise.resolve({ id: VALID_UUID }) }
    );
    expect(extraQueryRes.status).toBe(400);
    expect(extraQueryRes.headers.get("cache-control")).toBe("no-store");
    expect(getJobDiagnosisMock).not.toHaveBeenCalled();
  });

  it("returns 404 when no job exists for a valid UUID", async () => {
    getJobDiagnosisMock.mockResolvedValueOnce(null);

    const res = await GET(
      new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics`),
      { params: Promise.resolve({ id: VALID_UUID }) }
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "Job unavailable" });
  });

  it("returns 200 with diagnosis payload and 503 without leaking details on backend failure", async () => {
    const report = { id: VALID_UUID, status: "failed", summary: "HTTP 403 upstream" };
    getJobDiagnosisMock.mockResolvedValueOnce(report);

    const okRes = await GET(
      new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics`),
      { params: Promise.resolve({ id: VALID_UUID }) }
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(await okRes.json()).toEqual(report);

    getJobDiagnosisMock.mockRejectedValueOnce(new Error("DB timeout secret=xyz"));
    const errRes = await GET(
      new NextRequest(`http://localhost:3000/api/downloads/${VALID_UUID}/diagnostics`),
      { params: Promise.resolve({ id: VALID_UUID }) }
    );
    expect(errRes.status).toBe(503);
    expect(errRes.headers.get("cache-control")).toBe("no-store");
    const body = (await errRes.json()) as { error: string };
    expect(body).toEqual({ error: "Diagnosis unavailable" });
    expect(body.error).not.toContain("xyz");
  });
});
