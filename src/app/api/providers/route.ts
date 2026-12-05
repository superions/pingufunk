import { NextResponse } from "next/server";
import { getProvidersOverview, getSourceModulesOverview } from "@/sources/registry";
import { describeError, logger } from "@/lib/logger";

/**
 * GET /api/providers - List all search providers and isolated source modules with their status.
 */
export async function GET() {
  try {
    const [providers, sourceModules] = await Promise.all([
      getProvidersOverview(),
      getSourceModulesOverview(),
    ]);
    return NextResponse.json(
      { providers, sourceModules },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    logger.error("Providers", "Failed to get providers overview", { ...describeError(error) });
    return NextResponse.json(
      { error: "Failed to get providers" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
