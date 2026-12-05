import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { clearAllRuntimeCaches } from "@/orchestration/cache";

// DELETE /api/cache - Clear all caches
export async function DELETE(request: NextRequest) {
  const csrfBlocked = checkCsrfOrigin(request);
  if (csrfBlocked) return csrfBlocked;
  try {
    // Clear in-memory caches
    clearAllRuntimeCaches();

    return NextResponse.json({
      success: true,
      cleared: {
        memoryCaches: ["metadataCaches", "rulesetsCache"],
        legacyDatabaseRows: "preserved",
      },
    });
  } catch {
    console.error("Failed to clear cache");
    return NextResponse.json({ error: "Failed to clear cache" }, { status: 500 });
  }
}

// GET /api/cache - Get cache statistics
export async function GET() {
  try {
    const seriesCount = await prisma.tvdbSeries.count();
    const episodesCount = await prisma.tvdbEpisode.count();

    return NextResponse.json({
      tvdbSeries: seriesCount,
      tvdbEpisodes: episodesCount,
    });
  } catch {
    console.error("Failed to get cache stats");
    return NextResponse.json({ error: "Failed to get cache stats" }, { status: 500 });
  }
}
