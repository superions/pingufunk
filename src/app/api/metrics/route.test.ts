import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { verifyApiKeyMock, getUiAuthConfigMock, getForwardAuthConfigMock, getUiSessionEpochMock } =
  vi.hoisted(() => ({
    verifyApiKeyMock: vi.fn(),
    getUiAuthConfigMock: vi.fn(),
    getForwardAuthConfigMock: vi.fn(),
    getUiSessionEpochMock: vi.fn(async () => 1),
  }));

vi.mock("@/lib/api-key-auth", () => ({
  verifyApiKey: verifyApiKeyMock,
}));

vi.mock("@/lib/ui-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/ui-auth")>("@/lib/ui-auth");
  return {
    ...actual,
    getUiAuthConfig: getUiAuthConfigMock,
    getForwardAuthConfig: getForwardAuthConfigMock,
  };
});

vi.mock("@/lib/ui-session-revocation", () => ({
  getUiSessionEpoch: getUiSessionEpochMock,
}));

vi.mock("@/lib/db", () => ({
  databaseProvider: "sqlite",
  databaseSizeBytes: vi.fn(async () => 4096),
  databasePoolMetrics: vi.fn(async () => ({ total: 1, idle: 0, waiting: 0 })),
  prisma: {
    download: {
      groupBy: vi.fn(async () => [{ status: "completed", _count: { _all: 5 } }]),
      findMany: vi.fn(async () => []),
    },
  },
}));

vi.mock("@/catalogue/sync", () => ({
  getCatalogueSyncStatus: vi.fn(async () => ({
    backend: "sqlite",
    itemCount: 1234,
    lastFullSyncAt: new Date(Date.now() - 60_000).toISOString(),
    lastDiffSyncAt: null,
    fullEtag: null,
    fullLastModified: null,
    diffEtag: null,
    diffLastModified: null,
    lastError: null,
    updatedAt: new Date(Date.now() - 60_000).toISOString(),
    running: false,
    minDurationSeconds: 120,
  })),
}));

vi.mock("@/sources/enrichment-health", () => ({
  getEnrichmentHealthSummary: vi.fn(async () => ({
    modules: [{ sourceModule: "ard", total: 10, okComplete: 8, okIncomplete: 1, unavailable: 1 }],
    totals: { total: 10, okComplete: 8, okIncomplete: 1, unavailable: 1 },
  })),
}));

vi.mock("@/lib/download-paths", () => ({
  getDownloadBasePath: vi.fn(async () => process.cwd()),
}));

import { createUiSessionToken, UI_SESSION_COOKIE_NAME } from "@/lib/ui-auth";
import { GET } from "./route";

describe("GET /api/metrics Prometheus scrape & dual-auth contract (R7.1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUiSessionEpochMock.mockResolvedValue(1);
    getForwardAuthConfigMock.mockResolvedValue({ state: "disabled" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("allows Prometheus scrape with X-Api-Key even when Web-UI password auth is active", async () => {
    verifyApiKeyMock.mockResolvedValue({ ok: true, configured: true });
    getUiAuthConfigMock.mockResolvedValue({ state: "enabled", password: "secret-ui-password" });

    const req = new NextRequest("http://localhost:6767/api/metrics", {
      headers: { "X-Api-Key": "valid-api-key" },
    });
    const res = await GET(req);
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain; version=0.0.4");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(body).toContain("# TYPE pingufunk_catalogue_items gauge");
    expect(body).toContain("pingufunk_catalogue_items 1234");
    expect(body).toContain('pingufunk_downloads_total{status="completed"} 5');
    expect(body).not.toContain("secret-ui-password");
    expect(body).not.toContain("valid-api-key");
  });

  it("returns 401 when UI password or API key is configured and caller provides neither", async () => {
    verifyApiKeyMock.mockResolvedValue({ ok: false, reason: "unauthorized" });
    getUiAuthConfigMock.mockResolvedValue({ state: "enabled", password: "secret-ui-password" });

    const res = await GET(new NextRequest("http://localhost:6767/api/metrics"));
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("allows authenticated Web-UI session cookie when API key is absent", async () => {
    verifyApiKeyMock.mockResolvedValue({ ok: true, configured: false });
    getUiAuthConfigMock.mockResolvedValue({ state: "enabled", password: "secret-ui-password" });

    const cookie = createUiSessionToken("secret-ui-password", { epoch: 1 });
    const req = new NextRequest("http://localhost:6767/api/metrics", {
      headers: { cookie: `${UI_SESSION_COOKIE_NAME}=${cookie}` },
    });
    const res = await GET(req);
    expect(res.status).toBe(200);
  });

  it("fails closed with 503 when auth configuration is misconfigured", async () => {
    verifyApiKeyMock.mockResolvedValue({ ok: false, reason: "misconfigured" });
    getUiAuthConfigMock.mockResolvedValue({ state: "disabled" });

    const res = await GET(new NextRequest("http://localhost:6767/api/metrics"));
    expect(res.status).toBe(503);
  });

  it("serves metrics in open mode when neither API key nor UI auth is configured", async () => {
    verifyApiKeyMock.mockResolvedValue({ ok: true, configured: false });
    getUiAuthConfigMock.mockResolvedValue({ state: "disabled" });

    const res = await GET(new NextRequest("http://localhost:6767/api/metrics"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("pingufunk_process_uptime_seconds");
  });
});
