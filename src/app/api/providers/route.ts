import { NextResponse } from "next/server";
import { getProvidersOverview } from "@/sources/registry";
import { describeError, logger } from "@/lib/logger";

/**
 * GET /api/providers - List all providers and their status
 */
export async function GET() {
  try {
    const providers = await getProvidersOverview();
    return NextResponse.json({ providers }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logger.error("Providers", "Failed to get providers overview", { ...describeError(error) });
    return NextResponse.json(
      { error: "Failed to get providers" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
