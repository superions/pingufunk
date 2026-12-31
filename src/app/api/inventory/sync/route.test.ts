import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { getInventoryStatusMock, syncArrInventoryMock } = vi.hoisted(() => ({
  getInventoryStatusMock: vi.fn(),
  syncArrInventoryMock: vi.fn(),
}));

vi.mock("@/inventory/sync", () => ({
  getInventorySyncStatus: getInventoryStatusMock,
  syncArrInventory: syncArrInventoryMock,
}));

import { GET, POST } from "./route";

describe("/api/inventory/sync route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("GET returns snapshot sync status and redacts errors as 500", async () => {
    const sample = { sonarr: { enabled: true, count: 4 }, radarr: { enabled: false, count: 0 } };
    getInventoryStatusMock.mockResolvedValueOnce(sample);

    const okRes = await GET(new NextRequest("http://localhost:3000/api/inventory/sync"));
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual(sample);

    getInventoryStatusMock.mockRejectedValueOnce(new Error("apikey=arrsecret failed"));
    const errRes = await GET(new NextRequest("http://localhost:3000/api/inventory/sync"));
    expect(errRes.status).toBe(500);
    const errBody = (await errRes.json()) as { error: string };
    expect(errBody.error).toBe("Bestandsstatus derzeit nicht verfügbar.");
    expect(errBody.error).not.toContain("arrsecret");
  });

  it("POST enforces CSRF (403) and write gate (503)", async () => {
    const csrfRes = await POST(
      new NextRequest("http://localhost:3000/api/inventory/sync", {
        method: "POST",
        headers: { origin: "https://evil.example", host: "localhost:3000" },
      })
    );
    expect(csrfRes.status).toBe(403);
    expect(syncArrInventoryMock).not.toHaveBeenCalled();

    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    const maintRes = await POST(
      new NextRequest("http://localhost:3000/api/inventory/sync", { method: "POST" })
    );
    expect(maintRes.status).toBe(503);
    expect(syncArrInventoryMock).not.toHaveBeenCalled();
  });

  it("POST triggers syncArrInventory and sanitizes thrown failures", async () => {
    const synced = { sonarr: { enabled: true, count: 9 }, radarr: { enabled: true, count: 3 } };
    syncArrInventoryMock.mockResolvedValueOnce(synced);

    const okRes = await POST(
      new NextRequest("http://localhost:3000/api/inventory/sync", { method: "POST" })
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual(synced);

    syncArrInventoryMock.mockRejectedValueOnce(new Error("X-Api-Key: secret-sonarr-key"));
    const errRes = await POST(
      new NextRequest("http://localhost:3000/api/inventory/sync", { method: "POST" })
    );
    expect(errRes.status).toBe(500);
    const body = (await errRes.json()) as { error: string };
    expect(body.error).toBe("Bestands-Synchronisation fehlgeschlagen.");
    expect(body.error).not.toContain("secret-sonarr-key");
  });
});
