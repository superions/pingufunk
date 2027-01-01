import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSchemaReadiness: vi.fn(),
  downloadGroupBy: vi.fn(),
  arrSeriesCount: vi.fn(),
  arrEpisodeCount: vi.fn(),
  arrMovieCount: vi.fn(),
  sourceEnrichmentGroupBy: vi.fn(),
  getCatalogueSyncStatus: vi.fn(),
  getWorkerRuntimeState: vi.fn(),
  getLiveEventSubscriberCount: vi.fn(),
  writesEnabled: vi.fn(),
}));

vi.mock("@/server/runtime-readiness", () => ({
  boundedRuntimeRead: <T>(promise: Promise<T>) => promise,
  getSchemaReadiness: mocks.getSchemaReadiness,
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    download: { groupBy: mocks.downloadGroupBy },
    arrSeries: { count: mocks.arrSeriesCount },
    arrEpisode: { count: mocks.arrEpisodeCount },
    arrMovie: { count: mocks.arrMovieCount },
    sourceEnrichment: { groupBy: mocks.sourceEnrichmentGroupBy },
  },
}));
vi.mock("@/catalogue/store", () => ({
  getCatalogueStore: () => ({ status: mocks.getCatalogueSyncStatus }),
}));
vi.mock("@/server/download-manager", () => ({
  getWorkerRuntimeState: mocks.getWorkerRuntimeState,
}));
vi.mock("@/lib/live-events", () => ({
  getLiveEventSubscriberCount: mocks.getLiveEventSubscriberCount,
}));
vi.mock("@/lib/write-gate", () => ({
  writesEnabled: mocks.writesEnabled,
}));

import { GET } from "./route";

describe("GET /api/metrics (Welle 1 P5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSchemaReadiness.mockResolvedValue({ ready: true, state: "ready" });
    mocks.downloadGroupBy.mockResolvedValue([
      { status: "queued", _count: { _all: 3 } },
      { status: "processing", _count: { _all: 2 } },
      { status: "converting", _count: { _all: 1 } },
      { status: "completed", _count: { _all: 9 } },
    ]);
    mocks.arrSeriesCount.mockResolvedValue(4);
    mocks.arrEpisodeCount.mockResolvedValue(42);
    mocks.arrMovieCount.mockResolvedValue(7);
    mocks.sourceEnrichmentGroupBy.mockResolvedValue([
      { status: "ok", _count: { _all: 12 } },
      { status: "error", _count: { _all: 1 } },
    ]);
    mocks.getCatalogueSyncStatus.mockResolvedValue({ itemCount: 123456 });
    mocks.getWorkerRuntimeState.mockReturnValue({ state: "idle" });
    mocks.getLiveEventSubscriberCount.mockReturnValue(2);
    mocks.writesEnabled.mockReturnValue(true);
  });

  it("emits Prometheus 0.0.4 text with Cache-Control no-store and folds legacy processing into converting", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(text).toContain("pingufunk_up 1\n");
    expect(text).toContain('pingufunk_downloads_total{status="queued"} 3\n');
    expect(text).toContain('pingufunk_downloads_total{status="converting"} 3\n');
    expect(text).toContain('pingufunk_downloads_total{status="completed"} 9\n');
    expect(text).toContain("pingufunk_catalogue_items 123456\n");
    expect(text).toContain('pingufunk_inventory_items{kind="episode"} 42\n');
    expect(text).toContain('pingufunk_enrichment_items{status="ok"} 12\n');
    expect(text).toContain("pingufunk_sse_clients 2\n");
  });

  it("returns 503 with pingufunk_up 0 without leaking error details when database queries fail", async () => {
    mocks.downloadGroupBy.mockRejectedValueOnce(
      new Error("postgresql://secret:pass@db.internal:5432/pingufunk")
    );
    const res = await GET();
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(text).toContain("pingufunk_up 0\n");
    expect(text).not.toContain("secret:pass");
    expect(text).not.toContain("db.internal");
  });
});
