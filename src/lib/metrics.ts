/**
 * Pure Prometheus text-exposition renderer (format 0.0.4) with strictly allowlisted
 * low-cardinality labels. Never accepts dynamic user strings, URLs, titles, or secrets.
 */

const WORKER_STATES = ["idle", "draining", "paused"] as const;
export type MetricWorkerState = (typeof WORKER_STATES)[number];

const DOWNLOAD_STATUSES = [
  "queued",
  "paused",
  "downloading",
  "converting",
  "completed",
  "failed",
] as const;
export type MetricDownloadStatus = (typeof DOWNLOAD_STATUSES)[number];

const INVENTORY_KINDS = ["series", "episode", "movie"] as const;
type MetricInventoryKind = (typeof INVENTORY_KINDS)[number];

const ENRICHMENT_STATUSES = ["ok", "error", "unavailable"] as const;
export type MetricEnrichmentStatus = (typeof ENRICHMENT_STATUSES)[number];

export interface MetricsSnapshot {
  up: boolean;
  processUptimeSeconds: number;
  writesEnabled: boolean;
  workerState: MetricWorkerState;
  downloadsByStatus: Partial<Record<MetricDownloadStatus, number>>;
  catalogueItems: number | null;
  inventoryByKind: Record<MetricInventoryKind, number>;
  enrichmentByStatus: Partial<Record<MetricEnrichmentStatus, number>>;
  sseClients: number;
}

function safeNonNegativeNumber(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function safeNonNegativeInt(value: number | undefined | null): number {
  return Math.trunc(safeNonNegativeNumber(value));
}

export function renderPrometheusMetrics(snapshot: MetricsSnapshot): string {
  const lines: string[] = [];

  lines.push(
    "# HELP pingufunk_up Whether Pingufunk database readiness checks succeeded (1=up, 0=degraded)."
  );
  lines.push("# TYPE pingufunk_up gauge");
  lines.push(`pingufunk_up ${snapshot.up ? 1 : 0}`);

  lines.push("# HELP pingufunk_process_uptime_seconds Process uptime in seconds.");
  lines.push("# TYPE pingufunk_process_uptime_seconds gauge");
  lines.push(
    `pingufunk_process_uptime_seconds ${safeNonNegativeNumber(snapshot.processUptimeSeconds).toFixed(3)}`
  );

  lines.push(
    "# HELP pingufunk_writes_enabled Whether Pingufunk write mode is active (1=enabled, 0=maintenance)."
  );
  lines.push("# TYPE pingufunk_writes_enabled gauge");
  lines.push(`pingufunk_writes_enabled ${snapshot.writesEnabled ? 1 : 0}`);

  lines.push(
    "# HELP pingufunk_worker_state Current download worker supervisor state (1=active state)."
  );
  lines.push("# TYPE pingufunk_worker_state gauge");
  for (const state of WORKER_STATES) {
    lines.push(
      `pingufunk_worker_state{state="${state}"} ${snapshot.workerState === state ? 1 : 0}`
    );
  }

  lines.push("# HELP pingufunk_downloads_total Current download rows grouped by status.");
  lines.push("# TYPE pingufunk_downloads_total gauge");
  for (const status of DOWNLOAD_STATUSES) {
    lines.push(
      `pingufunk_downloads_total{status="${status}"} ${safeNonNegativeInt(snapshot.downloadsByStatus[status])}`
    );
  }

  lines.push(
    "# HELP pingufunk_catalogue_items Total indexed items in the local Mediathek catalogue."
  );
  lines.push("# TYPE pingufunk_catalogue_items gauge");
  lines.push(`pingufunk_catalogue_items ${safeNonNegativeInt(snapshot.catalogueItems)}`);

  lines.push(
    "# HELP pingufunk_inventory_items Total monitored Arr inventory snapshot items by kind."
  );
  lines.push("# TYPE pingufunk_inventory_items gauge");
  for (const kind of INVENTORY_KINDS) {
    lines.push(
      `pingufunk_inventory_items{kind="${kind}"} ${safeNonNegativeInt(snapshot.inventoryByKind[kind])}`
    );
  }

  lines.push("# HELP pingufunk_enrichment_items Total cached source enrichment records by status.");
  lines.push("# TYPE pingufunk_enrichment_items gauge");
  for (const status of ENRICHMENT_STATUSES) {
    lines.push(
      `pingufunk_enrichment_items{status="${status}"} ${safeNonNegativeInt(snapshot.enrichmentByStatus[status])}`
    );
  }

  lines.push("# HELP pingufunk_sse_clients Active Server-Sent Events subscribers.");
  lines.push("# TYPE pingufunk_sse_clients gauge");
  lines.push(`pingufunk_sse_clients ${safeNonNegativeInt(snapshot.sseClients)}`);

  return `${lines.join("\n")}\n`;
}
