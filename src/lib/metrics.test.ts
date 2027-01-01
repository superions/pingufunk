import { describe, expect, it } from "vitest";
import { renderPrometheusMetrics } from "./metrics";

describe("Prometheus metrics renderer (Welle 1 P5)", () => {
  it("renders valid Prometheus 0.0.4 exposition lines with strictly fixed allowlisted labels", () => {
    const text = renderPrometheusMetrics({
      up: true,
      processUptimeSeconds: 123.4567,
      writesEnabled: true,
      workerState: "draining",
      downloadsByStatus: { queued: 2, downloading: 1, completed: 15, failed: 1 },
      catalogueItems: 543210,
      inventoryByKind: { series: 12, episode: 340, movie: 27 },
      enrichmentByStatus: { ok: 40, error: 2, unavailable: 5 },
      sseClients: 3,
    });

    expect(text).toContain("# TYPE pingufunk_up gauge\npingufunk_up 1\n");
    expect(text).toContain("pingufunk_process_uptime_seconds 123.457\n");
    expect(text).toContain("pingufunk_writes_enabled 1\n");
    expect(text).toContain('pingufunk_worker_state{state="idle"} 0\n');
    expect(text).toContain('pingufunk_worker_state{state="draining"} 1\n');
    expect(text).toContain('pingufunk_worker_state{state="paused"} 0\n');
    expect(text).toContain('pingufunk_downloads_total{status="queued"} 2\n');
    expect(text).toContain('pingufunk_downloads_total{status="paused"} 0\n');
    expect(text).toContain('pingufunk_downloads_total{status="completed"} 15\n');
    expect(text).toContain("pingufunk_catalogue_items 543210\n");
    expect(text).toContain('pingufunk_inventory_items{kind="series"} 12\n');
    expect(text).toContain('pingufunk_inventory_items{kind="episode"} 340\n');
    expect(text).toContain('pingufunk_inventory_items{kind="movie"} 27\n');
    expect(text).toContain('pingufunk_enrichment_items{status="ok"} 40\n');
    expect(text).toContain('pingufunk_enrichment_items{status="error"} 2\n');
    expect(text).toContain('pingufunk_enrichment_items{status="unavailable"} 5\n');
    expect(text).toContain("pingufunk_sse_clients 3\n");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("sanitizes negative, NaN, and Infinity values to 0", () => {
    const text = renderPrometheusMetrics({
      up: false,
      processUptimeSeconds: Number.NaN,
      writesEnabled: false,
      workerState: "idle",
      downloadsByStatus: { queued: -5 },
      catalogueItems: null,
      inventoryByKind: { series: Number.POSITIVE_INFINITY, episode: -1, movie: 0 },
      enrichmentByStatus: {},
      sseClients: Number.NEGATIVE_INFINITY,
    });

    expect(text).toContain("pingufunk_up 0\n");
    expect(text).toContain("pingufunk_process_uptime_seconds 0.000\n");
    expect(text).toContain("pingufunk_writes_enabled 0\n");
    expect(text).toContain('pingufunk_downloads_total{status="queued"} 0\n');
    expect(text).toContain("pingufunk_catalogue_items 0\n");
    expect(text).toContain('pingufunk_inventory_items{kind="series"} 0\n');
    expect(text).toContain('pingufunk_inventory_items{kind="episode"} 0\n');
    expect(text).toContain("pingufunk_sse_clients 0\n");
  });
});
