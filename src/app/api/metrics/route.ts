import * as fs from "node:fs/promises";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { getCatalogueSyncStatus } from "@/catalogue/sync";
import { verifyApiKey } from "@/lib/api-key-auth";
import { databasePoolMetrics, databaseProvider, databaseSizeBytes, prisma } from "@/lib/db";
import { getDownloadBasePath } from "@/lib/download-paths";
import { getDownloadTempPath } from "@/lib/env";
import { describeError, logger } from "@/lib/logger";
import { renderPrometheusMetrics, type RuntimeMetricsSnapshot } from "@/lib/metrics";
import {
  extractTrustedForwardAuthUser,
  getForwardAuthConfig,
  getUiAuthConfig,
  parseAndVerifyUiSessionToken,
  UI_SESSION_COOKIE_NAME,
} from "@/lib/ui-auth";
import { getUiSessionEpoch } from "@/lib/ui-session-revocation";
import { writesEnabled } from "@/lib/write-gate";
import { getWorkerRuntimeState } from "@/server/download-manager";
import { boundedRuntimeRead } from "@/server/runtime-readiness";
import { getEnrichmentHealthSummary } from "@/sources/enrichment-health";
import { downloadWorkerFamily } from "@/transports/dispatch";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

type MetricsAuthOutcome = "authorized" | "unauthorized" | "misconfigured";

/**
 * Dual-auth contract for `/api/metrics` (exempt from proxy Web-UI gate so Prometheus scrapers
 * presenting `X-Api-Key` / `?apikey=` work even when `PINGUFUNK_UI_PASSWORD` is enabled):
 * - Any misconfigured credential file/env fails closed (`503`).
 * - Authorized if: valid `PINGUFUNK_API_KEY`, OR valid unrevoked Web-UI session cookie,
 *   OR verified Forward-Auth-Only proxy header + `Remote-User`, OR neither API key nor UI auth
 *   is configured (open local deployment).
 * - Otherwise `401`.
 */
async function authorizeMetricsRequest(request: NextRequest): Promise<MetricsAuthOutcome> {
  const [apiKeyResult, uiAuth, forwardAuth] = await Promise.all([
    verifyApiKey(request),
    getUiAuthConfig(),
    getForwardAuthConfig(),
  ]);

  if (
    (!apiKeyResult.ok && apiKeyResult.reason === "misconfigured") ||
    uiAuth.state === "misconfigured" ||
    forwardAuth.state === "misconfigured"
  ) {
    return "misconfigured";
  }

  const apiKeyConfigured = apiKeyResult.ok ? apiKeyResult.configured : true;
  const uiAuthConfigured = uiAuth.state === "enabled" || forwardAuth.state === "enabled";

  // 1. Valid configured API key grants scraper access regardless of Web-UI auth mode.
  if (apiKeyConfigured && apiKeyResult.ok) {
    return "authorized";
  }

  // 2. Valid Web-UI password session cookie grants browser/operator access.
  if (uiAuth.state === "enabled") {
    const token = request.cookies.get(UI_SESSION_COOKIE_NAME)?.value;
    const parsed = parseAndVerifyUiSessionToken(token, uiAuth.password);
    if (parsed.valid) {
      const minEpoch = await getUiSessionEpoch();
      if (parsed.epoch >= minEpoch) {
        return "authorized";
      }
    }
  } else if (forwardAuth.state === "enabled") {
    // 3. Forward-Auth-Only mode accepts verified proxy shared secret + Remote-User.
    if (extractTrustedForwardAuthUser(request, forwardAuth)) {
      return "authorized";
    }
  }

  // 4. Open deployment when neither API key nor Web-UI auth is configured.
  if (!apiKeyConfigured && !uiAuthConfigured) {
    return "authorized";
  }

  return "unauthorized";
}

async function readMountSpace(
  mount: "download" | "temp",
  dir: string
): Promise<{ mount: "download" | "temp"; freeBytes: number; totalBytes: number } | null> {
  try {
    const stats = await fs.statfs(dir);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    if (!Number.isFinite(freeBytes) || !Number.isFinite(totalBytes) || totalBytes < 0) {
      return null;
    }
    return { mount, freeBytes: Math.max(0, freeBytes), totalBytes };
  } catch {
    return null;
  }
}

async function collectDiskMetrics(): Promise<RuntimeMetricsSnapshot["disk"]> {
  try {
    const downloadDir = path.resolve(await getDownloadBasePath());
    const tempDir = path.resolve(getDownloadTempPath(downloadDir));
    const entries: Array<{ mount: "download" | "temp"; freeBytes: number; totalBytes: number }> =
      [];
    const downloadSpace = await readMountSpace("download", downloadDir);
    if (downloadSpace) entries.push(downloadSpace);
    const tempSpace =
      tempDir === downloadDir
        ? downloadSpace
          ? { ...downloadSpace, mount: "temp" as const }
          : null
        : await readMountSpace("temp", tempDir);
    if (tempSpace) entries.push(tempSpace);
    return entries;
  } catch {
    return [];
  }
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  let authOutcome: MetricsAuthOutcome;
  try {
    authOutcome = await boundedRuntimeRead(authorizeMetricsRequest(request));
  } catch (error) {
    logger.error("Metrics", "Metrics authorization check failed", describeError(error));
    return new NextResponse("Metrics authorization unavailable\n", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE_HEADERS },
    });
  }

  if (authOutcome === "misconfigured") {
    return new NextResponse("Metrics authentication is misconfigured\n", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE_HEADERS },
    });
  }
  if (authOutcome === "unauthorized") {
    return new NextResponse("Unauthorized\n", {
      status: 401,
      headers: { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE_HEADERS },
    });
  }

  try {
    const enabled = writesEnabled();
    const worker = getWorkerRuntimeState();

    const [
      catalogueStatus,
      statusGroups,
      activeRows,
      enrichmentSummary,
      sizeBytes,
      poolMetrics,
      diskMetrics,
    ] = await boundedRuntimeRead(
      Promise.all([
        getCatalogueSyncStatus().catch(() => null),
        prisma.download
          .groupBy({ by: ["status"], _count: { _all: true } })
          .catch(() => [] as Array<{ status: string; _count: { _all: number } }>),
        prisma.download
          .findMany({
            where: { status: { in: ["downloading", "converting"] } },
            select: { url: true, mediaExpectations: true },
          })
          .catch(() => [] as Array<{ url: string; mediaExpectations: string | null }>),
        getEnrichmentHealthSummary().catch(() => null),
        databaseSizeBytes().catch(() => null),
        databasePoolMetrics().catch(() => null),
        collectDiskMetrics(),
      ]),
      4_000
    );

    const activeDownloadsByTransport: Record<"mp4" | "hls" | "youtube", number> = {
      mp4: 0,
      hls: 0,
      youtube: 0,
    };
    for (const row of activeRows) {
      const transport = downloadWorkerFamily(row.url, row.mediaExpectations);
      activeDownloadsByTransport[transport] = (activeDownloadsByTransport[transport] ?? 0) + 1;
    }

    const downloadsByStatus: Record<string, number> = {};
    for (const group of statusGroups) {
      downloadsByStatus[group.status] = group._count._all;
    }

    const lastSyncIso =
      catalogueStatus?.lastDiffSyncAt ??
      catalogueStatus?.lastFullSyncAt ??
      catalogueStatus?.updatedAt ??
      null;
    const lastSyncMs = lastSyncIso ? Date.parse(lastSyncIso) : Number.NaN;
    const catalogueAgeSeconds = Number.isFinite(lastSyncMs)
      ? Math.max(0, (Date.now() - lastSyncMs) / 1000)
      : null;

    const snapshot: RuntimeMetricsSnapshot = {
      uptimeSeconds: process.uptime(),
      writesEnabled: enabled,
      workerState: enabled ? worker.state : "disabled",
      workerLeaseHeld: worker.exclusiveOwnership === "held",
      ...(catalogueStatus
        ? {
            catalogue: {
              itemCount: catalogueStatus.itemCount,
              ageSeconds: catalogueAgeSeconds,
              hasError: Boolean(catalogueStatus.lastError),
            },
          }
        : {}),
      activeDownloadsByTransport,
      downloadsByStatus,
      enrichmentByModule:
        enrichmentSummary?.modules.map((mod) => ({
          sourceModule: mod.sourceModule,
          okComplete: mod.okComplete,
          okIncomplete: mod.okIncomplete,
          unavailable: mod.unavailable,
        })) ?? [],
      database: {
        provider: databaseProvider === "postgresql" ? "postgresql" : "sqlite",
        sizeBytes,
        pool: poolMetrics,
      },
      disk: diskMetrics,
    };

    return new NextResponse(renderPrometheusMetrics(snapshot), {
      status: 200,
      headers: {
        "Content-Type": PROMETHEUS_CONTENT_TYPE,
        ...NO_STORE_HEADERS,
      },
    });
  } catch (error) {
    logger.error("Metrics", "Failed to render Prometheus metrics", describeError(error));
    return new NextResponse("Metrics temporarily unavailable\n", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE_HEADERS },
    });
  }
}
