import { NextResponse } from "next/server";
import { getCatalogueStore } from "@/catalogue/store";
import { prisma } from "@/lib/db";
import { getLiveEventSubscriberCount } from "@/lib/live-events";
import {
  renderPrometheusMetrics,
  type MetricDownloadStatus,
  type MetricEnrichmentStatus,
  type MetricWorkerState,
} from "@/lib/metrics";
import { writesEnabled } from "@/lib/write-gate";
import { getWorkerRuntimeState } from "@/server/download-manager";
import { boundedRuntimeRead, getSchemaReadiness } from "@/server/runtime-readiness";

export const dynamic = "force-dynamic";

const PROMETHEUS_HEADERS = {
  "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
  "Cache-Control": "no-store",
} as const;

const DOWNLOAD_STATUS_MAP: Readonly<Record<string, MetricDownloadStatus>> = {
  queued: "queued",
  paused: "paused",
  downloading: "downloading",
  converting: "converting",
  processing: "converting",
  completed: "completed",
  failed: "failed",
};

const ENRICHMENT_STATUS_MAP: Readonly<Record<string, MetricEnrichmentStatus>> = {
  ok: "ok",
  error: "error",
  unavailable: "unavailable",
};

function normalizeWorkerState(raw: string): MetricWorkerState {
  if (raw === "draining" || raw === "paused") return raw;
  return "idle";
}

/**
 * Collect lightweight metric snapshots sequentially (max 1 active Prisma connection)
 * so periodic Prometheus scrapes never saturate PostgreSQL's `connection_limit=5` pool
 * or starve worker lease heartbeats and `/api/health?mode=ready`.
 */
async function collectMetricsDbSnapshot() {
  const schema = await getSchemaReadiness();
  if (!schema.ready) {
    return {
      ready: false,
      downloadGroups: [] as Array<{ status: string; _count: { _all: number } }>,
      seriesCount: 0,
      episodeCount: 0,
      movieCount: 0,
      enrichmentGroups: [] as Array<{ status: string; _count: { _all: number } }>,
      catalogueItemCount: 0,
    };
  }
  const downloadGroups = await prisma.download.groupBy({
    by: ["status"],
    _count: { _all: true },
  });
  const seriesCount = await prisma.arrSeries.count();
  const episodeCount = await prisma.arrEpisode.count();
  const movieCount = await prisma.arrMovie.count();
  const enrichmentGroups = await prisma.sourceEnrichment.groupBy({
    by: ["status"],
    _count: { _all: true },
  });
  const catalogueStatus = await getCatalogueStore()
    .status()
    .catch(() => null);
  return {
    ready: true,
    downloadGroups,
    seriesCount,
    episodeCount,
    movieCount,
    enrichmentGroups,
    catalogueItemCount: catalogueStatus?.itemCount ?? 0,
  };
}

/**
 * Prometheus text-exposition scrape endpoint with strictly fixed, low-cardinality labels.
 * Protected by `src/proxy.ts` Web-UI authentication when configured; never emits secrets,
 * URLs, show names, or dynamic user labels.
 */
export async function GET(): Promise<Response> {
  const workerState = normalizeWorkerState(getWorkerRuntimeState().state);
  const sseClients = getLiveEventSubscriberCount();
  const isWritable = writesEnabled();
  const uptimeSeconds = process.uptime();

  try {
    const data = await boundedRuntimeRead(collectMetricsDbSnapshot());

    const downloadsByStatus: Partial<Record<MetricDownloadStatus, number>> = {};
    for (const row of data.downloadGroups) {
      const mapped = DOWNLOAD_STATUS_MAP[row.status];
      if (!mapped) continue;
      downloadsByStatus[mapped] = (downloadsByStatus[mapped] ?? 0) + row._count._all;
    }

    const enrichmentByStatus: Partial<Record<MetricEnrichmentStatus, number>> = {};
    for (const row of data.enrichmentGroups) {
      const mapped = ENRICHMENT_STATUS_MAP[row.status];
      if (!mapped) continue;
      enrichmentByStatus[mapped] = (enrichmentByStatus[mapped] ?? 0) + row._count._all;
    }

    const body = renderPrometheusMetrics({
      up: data.ready,
      processUptimeSeconds: uptimeSeconds,
      writesEnabled: isWritable,
      workerState,
      downloadsByStatus,
      catalogueItems: data.catalogueItemCount,
      inventoryByKind: {
        series: data.seriesCount,
        episode: data.episodeCount,
        movie: data.movieCount,
      },
      enrichmentByStatus,
      sseClients,
    });

    return new NextResponse(body, {
      status: data.ready ? 200 : 503,
      headers: PROMETHEUS_HEADERS,
    });
  } catch {
    const body = renderPrometheusMetrics({
      up: false,
      processUptimeSeconds: uptimeSeconds,
      writesEnabled: isWritable,
      workerState,
      downloadsByStatus: {},
      catalogueItems: 0,
      inventoryByKind: { series: 0, episode: 0, movie: 0 },
      enrichmentByStatus: {},
      sseClients,
    });
    return new NextResponse(body, { status: 503, headers: PROMETHEUS_HEADERS });
  }
}
