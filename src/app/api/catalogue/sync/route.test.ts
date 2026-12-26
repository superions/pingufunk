import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { getStatusMock, syncCatalogueMock } = vi.hoisted(() => ({
  getStatusMock: vi.fn(),
  syncCatalogueMock: vi.fn(),
}));

vi.mock("@/catalogue/sync", () => ({
  getCatalogueSyncStatus: getStatusMock,
  syncLocalCatalogue: syncCatalogueMock,
}));

import { GET, POST } from "./route";

describe("/api/catalogue/sync route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("GET returns catalogue status and hides internal error details on failure", async () => {
    getStatusMock.mockResolvedValueOnce({ backend: "sqlite", itemCount: 1234 });
    const okRes = await GET(new NextRequest("http://localhost:3000/api/catalogue/sync"));
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ backend: "sqlite", itemCount: 1234 });

    getStatusMock.mockRejectedValueOnce(new Error("sqlite busy file:/secret/db"));
    const errRes = await GET(new NextRequest("http://localhost:3000/api/catalogue/sync"));
    expect(errRes.status).toBe(500);
    const errBody = (await errRes.json()) as { error: string };
    expect(errBody.error).toBe("Katalog-Status nicht verfügbar");
    expect(errBody.error).not.toContain("/secret/db");
  });

  it("POST enforces CSRF (403) and write gate (503)", async () => {
    const csrfRes = await POST(
      new NextRequest("http://localhost:3000/api/catalogue/sync", {
        method: "POST",
        headers: { origin: "https://evil.example", host: "localhost:3000" },
      })
    );
    expect(csrfRes.status).toBe(403);
    expect(syncCatalogueMock).not.toHaveBeenCalled();

    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    const maintRes = await POST(
      new NextRequest("http://localhost:3000/api/catalogue/sync", { method: "POST" })
    );
    expect(maintRes.status).toBe(503);
    expect(syncCatalogueMock).not.toHaveBeenCalled();
  });

  it("POST validates mode enum (defaulting unknown values to auto) and returns result + status", async () => {
    syncCatalogueMock.mockResolvedValueOnce({ mode: "full", imported: 500 });
    getStatusMock.mockResolvedValueOnce({ backend: "sqlite", itemCount: 500 });

    const fullRes = await POST(
      new NextRequest("http://localhost:3000/api/catalogue/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "full" }),
      })
    );
    expect(fullRes.status).toBe(200);
    expect(syncCatalogueMock).toHaveBeenCalledWith({ mode: "full" });
    expect(await fullRes.json()).toEqual({
      result: { mode: "full", imported: 500 },
      status: { backend: "sqlite", itemCount: 500 },
    });

    syncCatalogueMock.mockResolvedValueOnce({ mode: "auto", imported: 10 });
    getStatusMock.mockResolvedValueOnce({ backend: "sqlite", itemCount: 510 });
    const fallbackRes = await POST(
      new NextRequest("http://localhost:3000/api/catalogue/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "DROP TABLE" }),
      })
    );
    expect(fallbackRes.status).toBe(200);
    expect(syncCatalogueMock).toHaveBeenLastCalledWith({ mode: "auto" });
  });

  it("POST returns 502 with sanitized error and optional status when sync fails", async () => {
    syncCatalogueMock.mockRejectedValueOnce(new Error("upstream HTTP 503 token=topsecret"));
    getStatusMock.mockResolvedValueOnce({ backend: "sqlite", itemCount: 50, lastError: "failed" });

    const res = await POST(
      new NextRequest("http://localhost:3000/api/catalogue/sync", { method: "POST" })
    );
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string; status: { itemCount: number } | null };
    expect(body.error).toBe("Katalog-Aktualisierung fehlgeschlagen");
    expect(body.error).not.toContain("topsecret");
    expect(body.status?.itemCount).toBe(50);
  });
});
