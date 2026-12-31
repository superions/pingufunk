import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withDecisionDiagnostics } from "./decision-diagnostics-runtime";
import { logger, sanitizeCorrelationToken, withLogCorrelation } from "./logger";
import {
  observeHttpRequest,
  recordCacheEvent,
  renderPrometheusMetrics,
  resetMetricsForTests,
} from "./metrics";

describe("Prometheus metrics registry & JSON request correlation logs (R7.1)", () => {
  const originalFormat = process.env.LOG_FORMAT;
  const originalLevel = process.env.LOG_LEVEL;

  beforeEach(() => {
    resetMetricsForTests();
  });

  afterEach(() => {
    if (originalFormat === undefined) delete process.env.LOG_FORMAT;
    else process.env.LOG_FORMAT = originalFormat;
    if (originalLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = originalLevel;
    vi.restoreAllMocks();
  });

  it("renders valid Prometheus text format with counters, latency histogram buckets, cache hits/misses and runtime gauges", () => {
    observeHttpRequest({ surface: "newznab", action: "tvsearch", status: 200, durationMs: 42 });
    observeHttpRequest({ surface: "newznab", action: "tvsearch", status: 503, durationMs: 1200 });
    observeHttpRequest({ surface: "sab", action: "queue", status: 200, durationMs: 8 });
    recordCacheEvent("tvdb", "hit");
    recordCacheEvent("tvdb", "hit");
    recordCacheEvent("tvdb", "miss");
    recordCacheEvent("miss", "hit");

    const text = renderPrometheusMetrics({
      uptimeSeconds: 123.45,
      writesEnabled: true,
      workerState: "idle",
      workerLeaseHeld: true,
      catalogue: { itemCount: 42000, ageSeconds: 180, hasError: false },
      activeDownloadsByTransport: { mp4: 2, hls: 1, youtube: 0 },
      downloadsByStatus: { queued: 3, downloading: 3, completed: 99, failed: 1 },
      enrichmentByModule: [
        { sourceModule: "ard", okComplete: 50, okIncomplete: 4, unavailable: 2 },
        { sourceModule: "zdf", okComplete: 30, okIncomplete: 0, unavailable: 1 },
      ],
      database: {
        provider: "postgresql",
        sizeBytes: 10_485_760,
        pool: { total: 4, idle: 3, waiting: 0 },
      },
      disk: [{ mount: "download", freeBytes: 50_000_000_000, totalBytes: 100_000_000_000 }],
    });

    expect(text).toContain("# TYPE pingufunk_http_requests_total counter");
    expect(text).toContain(
      'pingufunk_http_requests_total{surface="newznab",action="tvsearch",status_class="2xx"} 1'
    );
    expect(text).toContain(
      'pingufunk_http_requests_total{surface="newznab",action="tvsearch",status_class="5xx"} 1'
    );
    expect(text).toContain("# TYPE pingufunk_http_request_duration_seconds histogram");
    expect(text).toContain(
      'pingufunk_http_request_duration_seconds_bucket{surface="newznab",action="tvsearch",le="0.05"} 1'
    );
    expect(text).toContain(
      'pingufunk_http_request_duration_seconds_bucket{surface="newznab",action="tvsearch",le="+Inf"} 2'
    );
    expect(text).toContain(
      'pingufunk_http_request_duration_seconds_count{surface="newznab",action="tvsearch"} 2'
    );
    expect(text).toContain('pingufunk_metadata_cache_events_total{cache="tvdb",outcome="hit"} 2');
    expect(text).toContain('pingufunk_metadata_cache_events_total{cache="tvdb",outcome="miss"} 1');
    expect(text).toContain("pingufunk_catalogue_items 42000");
    expect(text).toContain('pingufunk_downloads_active{transport="mp4"} 2');
    expect(text).toContain('pingufunk_downloads_active{transport="hls"} 1');
    expect(text).toContain("pingufunk_worker_lease_held 1");
    expect(text).toContain(
      'pingufunk_enrichment_entries{source_module="ard",status="ok_complete"} 50'
    );
    expect(text).toContain(
      'pingufunk_database_pool_connections{provider="postgresql",state="idle"} 3'
    );
    expect(text).toContain('pingufunk_disk_free_bytes{mount="download"} 50000000000');
  });

  it("attaches AsyncLocalStorage requestId and diagnostic correlationId to LOG_FORMAT=json entries", async () => {
    process.env.LOG_FORMAT = "json";
    process.env.LOG_LEVEL = "info";
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
      lines.push(String(msg));
    });

    expect(sanitizeCorrelationToken("req-abc_123.4")).toBe("req-abc_123.4");
    expect(sanitizeCorrelationToken("bad\nnewline")).toBeUndefined();

    const { report } = await withLogCorrelation({ requestId: "req-42" }, () =>
      withDecisionDiagnostics(async () => {
        logger.info("MetricsTest", "correlated message");
        return "ok";
      })
    );

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.requestId).toBe("req-42");
    expect(parsed.correlationId).toBe(report.correlationId);
    expect(parsed.scope).toBe("MetricsTest");
    expect(parsed.msg).toBe("correlated message");
  });
});
