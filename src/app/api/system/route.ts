import { NextResponse } from "next/server";
import packageJson from "../../../../package.json";
import { withApiHandler } from "@/lib/api-handler";
import { prisma, databaseProvider, databaseSizeBytes } from "@/lib/db";
import { getPublicUrl } from "@/lib/env";
import { getToolCapabilities, unavailableToolCapabilities } from "@/server/tool-capabilities";
import { boundedRuntimeRead, getSchemaReadiness, runtimeState } from "@/server/runtime-readiness";
import { getInventorySyncStatus } from "@/inventory/sync";
import { getCatalogueSyncStatus } from "@/catalogue/sync";
import { getEnrichmentWorkerStatus } from "@/server/enrichment-worker";

function sanitizedPublicUrl(): string | null {
  return getPublicUrl()?.href ?? null;
}

// GET /api/system - Get system information
export const GET = withApiHandler(
  { scope: "System", errorMessage: "System information temporarily unavailable" },
  async () => {
    const toolsPromise = boundedRuntimeRead(getToolCapabilities()).catch(
      unavailableToolCapabilities
    );
    const schemaPromise = getSchemaReadiness();
    const [
      shows,
      episodes,
      completed,
      inQueue,
      failed,
      configEntries,
      sizeBytes,
      tools,
      schema,
      inventory,
      catalogue,
    ] = await boundedRuntimeRead(
      Promise.all([
        prisma.tvdbSeries.count(),
        prisma.tvdbEpisode.count(),
        prisma.download.count({ where: { status: "completed" } }),
        // Include paused, muxing, and retained legacy processing states in the queue count.
        prisma.download.count({
          where: {
            status: { in: ["queued", "paused", "downloading", "converting", "processing"] },
          },
        }),
        prisma.download.count({ where: { status: "failed" } }),
        prisma.config.count(),
        databaseSizeBytes(),
        toolsPromise,
        schemaPromise,
        getInventorySyncStatus().catch(() => undefined),
        getCatalogueSyncStatus().catch(() => undefined),
      ])
    );
    if (!schema.ready) throw new Error("Runtime schema unavailable");

    return NextResponse.json({
      version: {
        app: packageJson.version,
        node: process.version,
        ffmpeg: tools.ffmpeg.version,
        ffprobe: tools.ffprobe.version,
        ytdlp: tools.ytdlp.version,
      },
      capabilities: tools,
      runtime: runtimeState(schema),
      database: {
        provider: databaseProvider,
        sizeBytes,
        shows,
        episodes,
        configEntries,
        historicalMetadata: true,
      },
      downloads: { completed, inQueue, failed },
      ...(inventory ? { inventory } : {}),
      ...(catalogue ? { catalogue } : {}),
      enrichment: getEnrichmentWorkerStatus(),
      publicUrl: sanitizedPublicUrl(),
      uptime: process.uptime(),
    });
  }
);
