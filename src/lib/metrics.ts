import { createProcessSingleton } from "./process-singleton";

export type HttpMetricSurface = "api" | "newznab" | "sab";
export type CacheMetricKind = "tvdb" | "miss";
export type CacheMetricOutcome = "hit" | "miss";

const LATENCY_BUCKETS_SECONDS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30] as const;
const MAX_HTTP_SERIES = 256;
const MAX_ACTION_LABEL_LENGTH = 48;

interface HistogramSeries {
  readonly surface: HttpMetricSurface;
  readonly action: string;
  readonly bucketCounts: number[];
  count: number;
  sumSeconds: number;
}

interface HttpRequestCounterSeries {
  readonly surface: HttpMetricSurface;
  readonly action: string;
  readonly statusClass: string;
  value: number;
}

interface MetricsRegistryState {
  readonly httpRequests: Map<string, HttpRequestCounterSeries>;
  readonly httpDurations: Map<string, HistogramSeries>;
  readonly cacheEvents: Map<
    string,
    { cache: CacheMetricKind; outcome: CacheMetricOutcome; value: number }
  >;
}

function getMetricsState(): MetricsRegistryState {
  return createProcessSingleton<MetricsRegistryState>("observability.prometheusMetrics", () => ({
    httpRequests: new Map(),
    httpDurations: new Map(),
    cacheEvents: new Map(),
  }));
}

function sanitizeLabelToken(raw: string | null | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_ACTION_LABEL_LENGTH);
  return cleaned || fallback;
}

function statusClassFor(status: number): string {
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return "other";
}

function escapePrometheusLabelValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return "";
  return `{${entries.map(([k, v]) => `${k}="${escapePrometheusLabelValue(v)}"`).join(",")}}`;
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return Number.isInteger(value) ? String(value) : Number(value.toFixed(6)).toString();
}

/**
 * Record an HTTP request counter and latency histogram observation for Prometheus `/api/metrics`.
 * Action labels are strictly sanitized and series cardinality is bounded to prevent label explosion.
 */
export function observeHttpRequest(input: {
  surface: HttpMetricSurface;
  action: string | null | undefined;
  status: number;
  durationMs: number;
}): void {
  const state = getMetricsState();
  const action = sanitizeLabelToken(input.action, "unknown");
  const statusClass = statusClassFor(input.status);
  const counterKey = `${input.surface}:${action}:${statusClass}`;

  const existingCounter = state.httpRequests.get(counterKey);
  if (existingCounter) {
    existingCounter.value += 1;
  } else if (state.httpRequests.size < MAX_HTTP_SERIES) {
    state.httpRequests.set(counterKey, {
      surface: input.surface,
      action,
      statusClass,
      value: 1,
    });
  }

  const durationSec = Math.max(0, Number.isFinite(input.durationMs) ? input.durationMs / 1000 : 0);
  const histKey = `${input.surface}:${action}`;
  let hist = state.httpDurations.get(histKey);
  if (!hist && state.httpDurations.size < MAX_HTTP_SERIES) {
    hist = {
      surface: input.surface,
      action,
      bucketCounts: Array.from({ length: LATENCY_BUCKETS_SECONDS.length }, () => 0),
      count: 0,
      sumSeconds: 0,
    };
    state.httpDurations.set(histKey, hist);
  }
  if (hist) {
    hist.count += 1;
    hist.sumSeconds += durationSec;
    for (let i = 0; i < LATENCY_BUCKETS_SECONDS.length; i += 1) {
      if (durationSec <= LATENCY_BUCKETS_SECONDS[i]) {
        hist.bucketCounts[i] += 1;
      }
    }
  }
}

/** Record an in-memory metadata cache hit or miss for Prometheus `/api/metrics`. */
export function recordCacheEvent(cache: CacheMetricKind, outcome: CacheMetricOutcome): void {
  const state = getMetricsState();
  const key = `${cache}:${outcome}`;
  const existing = state.cacheEvents.get(key);
  if (existing) {
    existing.value += 1;
  } else {
    state.cacheEvents.set(key, { cache, outcome, value: 1 });
  }
}

/** Reset in-process Prometheus counters and histograms (intended exclusively for unit tests). */
export function resetMetricsForTests(): void {
  const state = getMetricsState();
  state.httpRequests.clear();
  state.httpDurations.clear();
  state.cacheEvents.clear();
}

export interface RuntimeMetricsSnapshot {
  readonly uptimeSeconds: number;
  readonly writesEnabled: boolean;
  readonly workerState: string;
  readonly workerLeaseHeld: boolean;
  readonly catalogue?: {
    readonly itemCount: number;
    readonly ageSeconds: number | null;
    readonly hasError: boolean;
  };
  readonly activeDownloadsByTransport: Readonly<Record<"mp4" | "hls" | "youtube", number>>;
  readonly downloadsByStatus: Readonly<Record<string, number>>;
  readonly enrichmentByModule: ReadonlyArray<{
    readonly sourceModule: string;
    readonly okComplete: number;
    readonly okIncomplete: number;
    readonly unavailable: number;
  }>;
  readonly database: {
    readonly provider: "sqlite" | "postgresql";
    readonly sizeBytes: number | null;
    readonly pool: {
      readonly total: number;
      readonly idle: number;
      readonly waiting: number;
    } | null;
  };
  readonly disk: ReadonlyArray<{
    readonly mount: "download" | "temp";
    readonly freeBytes: number;
    readonly totalBytes: number;
  }>;
}

const WORKER_STATES = ["active", "draining", "idle", "paused", "disabled"] as const;
const DOWNLOAD_STATUSES = [
  "queued",
  "paused",
  "downloading",
  "converting",
  "completed",
  "failed",
] as const;

/**
 * Render all process counters, histograms, and live scrape-time runtime gauges in
 * standard Prometheus Text Exposition Format (`0.0.4`) with zero secrets or query strings.
 */
export function renderPrometheusMetrics(snapshot: RuntimeMetricsSnapshot): string {
  const state = getMetricsState();
  const lines: string[] = [];

  // Process uptime & write mode
  lines.push("# HELP pingufunk_process_uptime_seconds Process uptime in seconds.");
  lines.push("# TYPE pingufunk_process_uptime_seconds gauge");
  lines.push(`pingufunk_process_uptime_seconds ${formatNumber(snapshot.uptimeSeconds)}`);

  lines.push(
    "# HELP pingufunk_writes_enabled Whether Pingufunk database and file writes are enabled (1) or in maintenance mode (0)."
  );
  lines.push("# TYPE pingufunk_writes_enabled gauge");
  lines.push(`pingufunk_writes_enabled ${snapshot.writesEnabled ? 1 : 0}`);

  // Worker state & exclusive lease
  lines.push("# HELP pingufunk_worker_state Current process-local download worker state.");
  lines.push("# TYPE pingufunk_worker_state gauge");
  const normalizedWorkerState = sanitizeLabelToken(snapshot.workerState, "idle");
  for (const candidate of WORKER_STATES) {
    lines.push(
      `pingufunk_worker_state${formatLabels({ state: candidate })} ${normalizedWorkerState === candidate ? 1 : 0}`
    );
  }

  lines.push(
    "# HELP pingufunk_worker_lease_held Whether this process currently holds the exclusive worker lease (1) or not (0)."
  );
  lines.push("# TYPE pingufunk_worker_lease_held gauge");
  lines.push(`pingufunk_worker_lease_held ${snapshot.workerLeaseHeld ? 1 : 0}`);

  // HTTP / Newznab / SAB request counters
  lines.push(
    "# HELP pingufunk_http_requests_total Total handled HTTP, Newznab and SABnzbd requests by surface, action and status class."
  );
  lines.push("# TYPE pingufunk_http_requests_total counter");
  for (const entry of [...state.httpRequests.values()].sort((a, b) =>
    `${a.surface}:${a.action}:${a.statusClass}`.localeCompare(
      `${b.surface}:${b.action}:${b.statusClass}`
    )
  )) {
    lines.push(
      `pingufunk_http_requests_total${formatLabels({
        surface: entry.surface,
        action: entry.action,
        status_class: entry.statusClass,
      })} ${entry.value}`
    );
  }

  // HTTP / Newznab / SAB latency histograms
  lines.push(
    "# HELP pingufunk_http_request_duration_seconds Observed request latency in seconds by surface and action."
  );
  lines.push("# TYPE pingufunk_http_request_duration_seconds histogram");
  for (const hist of [...state.httpDurations.values()].sort((a, b) =>
    `${a.surface}:${a.action}`.localeCompare(`${b.surface}:${b.action}`)
  )) {
    for (let i = 0; i < LATENCY_BUCKETS_SECONDS.length; i += 1) {
      lines.push(
        `pingufunk_http_request_duration_seconds_bucket${formatLabels({
          surface: hist.surface,
          action: hist.action,
          le: String(LATENCY_BUCKETS_SECONDS[i]),
        })} ${hist.bucketCounts[i]}`
      );
    }
    lines.push(
      `pingufunk_http_request_duration_seconds_bucket${formatLabels({
        surface: hist.surface,
        action: hist.action,
        le: "+Inf",
      })} ${hist.count}`
    );
    lines.push(
      `pingufunk_http_request_duration_seconds_sum${formatLabels({
        surface: hist.surface,
        action: hist.action,
      })} ${formatNumber(hist.sumSeconds)}`
    );
    lines.push(
      `pingufunk_http_request_duration_seconds_count${formatLabels({
        surface: hist.surface,
        action: hist.action,
      })} ${hist.count}`
    );
  }

  // Metadata cache hit/miss counters
  lines.push("# HELP pingufunk_metadata_cache_events_total Metadata cache lookup hits and misses.");
  lines.push("# TYPE pingufunk_metadata_cache_events_total counter");
  for (const cache of ["tvdb", "miss"] as const) {
    for (const outcome of ["hit", "miss"] as const) {
      const value = state.cacheEvents.get(`${cache}:${outcome}`)?.value ?? 0;
      lines.push(
        `pingufunk_metadata_cache_events_total${formatLabels({ cache, outcome })} ${value}`
      );
    }
  }

  // Catalogue health
  if (snapshot.catalogue) {
    lines.push(
      "# HELP pingufunk_catalogue_items Total indexed entries in the local Mediathek catalogue."
    );
    lines.push("# TYPE pingufunk_catalogue_items gauge");
    lines.push(`pingufunk_catalogue_items ${snapshot.catalogue.itemCount}`);

    lines.push(
      "# HELP pingufunk_catalogue_age_seconds Seconds since the last successful catalogue sync (-1 if never synced)."
    );
    lines.push("# TYPE pingufunk_catalogue_age_seconds gauge");
    lines.push(
      `pingufunk_catalogue_age_seconds ${snapshot.catalogue.ageSeconds === null ? -1 : formatNumber(snapshot.catalogue.ageSeconds)}`
    );

    lines.push(
      "# HELP pingufunk_catalogue_sync_error Whether the last catalogue sync recorded an error (1) or succeeded (0)."
    );
    lines.push("# TYPE pingufunk_catalogue_sync_error gauge");
    lines.push(`pingufunk_catalogue_sync_error ${snapshot.catalogue.hasError ? 1 : 0}`);
  }

  // Active downloads by transport lane & total downloads by status
  lines.push(
    "# HELP pingufunk_downloads_active Active downloads currently executing per transport lane."
  );
  lines.push("# TYPE pingufunk_downloads_active gauge");
  for (const transport of ["mp4", "hls", "youtube"] as const) {
    lines.push(
      `pingufunk_downloads_active${formatLabels({ transport })} ${snapshot.activeDownloadsByTransport[transport] ?? 0}`
    );
  }

  lines.push("# HELP pingufunk_downloads_total Persisted download rows grouped by status.");
  lines.push("# TYPE pingufunk_downloads_total gauge");
  for (const status of DOWNLOAD_STATUSES) {
    lines.push(
      `pingufunk_downloads_total${formatLabels({ status })} ${snapshot.downloadsByStatus[status] ?? 0}`
    );
  }

  // Enrichment health per source module
  lines.push(
    "# HELP pingufunk_enrichment_entries Active non-expired source enrichment rows per module and completeness state."
  );
  lines.push("# TYPE pingufunk_enrichment_entries gauge");
  for (const entry of snapshot.enrichmentByModule) {
    const mod = sanitizeLabelToken(entry.sourceModule, "generic");
    lines.push(
      `pingufunk_enrichment_entries${formatLabels({ source_module: mod, status: "ok_complete" })} ${entry.okComplete}`
    );
    lines.push(
      `pingufunk_enrichment_entries${formatLabels({ source_module: mod, status: "ok_incomplete" })} ${entry.okIncomplete}`
    );
    lines.push(
      `pingufunk_enrichment_entries${formatLabels({ source_module: mod, status: "unavailable" })} ${entry.unavailable}`
    );
  }

  // Database size & pool connections
  if (snapshot.database.sizeBytes !== null) {
    lines.push("# HELP pingufunk_database_size_bytes Current database size in bytes.");
    lines.push("# TYPE pingufunk_database_size_bytes gauge");
    lines.push(
      `pingufunk_database_size_bytes${formatLabels({ provider: snapshot.database.provider })} ${snapshot.database.sizeBytes}`
    );
  }

  if (snapshot.database.pool) {
    lines.push(
      "# HELP pingufunk_database_pool_connections Observed database connections by state."
    );
    lines.push("# TYPE pingufunk_database_pool_connections gauge");
    for (const poolState of ["total", "idle", "waiting"] as const) {
      lines.push(
        `pingufunk_database_pool_connections${formatLabels({
          provider: snapshot.database.provider,
          state: poolState,
        })} ${snapshot.database.pool[poolState]}`
      );
    }
  }

  // Disk space
  if (snapshot.disk.length > 0) {
    lines.push(
      "# HELP pingufunk_disk_free_bytes Available disk space in bytes on configured storage mounts."
    );
    lines.push("# TYPE pingufunk_disk_free_bytes gauge");
    for (const entry of snapshot.disk) {
      lines.push(
        `pingufunk_disk_free_bytes${formatLabels({ mount: entry.mount })} ${entry.freeBytes}`
      );
    }
    lines.push(
      "# HELP pingufunk_disk_total_bytes Total disk capacity in bytes on configured storage mounts."
    );
    lines.push("# TYPE pingufunk_disk_total_bytes gauge");
    for (const entry of snapshot.disk) {
      lines.push(
        `pingufunk_disk_total_bytes${formatLabels({ mount: entry.mount })} ${entry.totalBytes}`
      );
    }
  }

  return `${lines.join("\n")}\n`;
}
