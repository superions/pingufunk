import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { getProvidersOverview, getSourceModulesOverview } from "@/sources/registry";

/**
 * GET /api/providers - List all search providers and isolated source modules with their status.
 */
export const GET = withApiHandler(
  { scope: "Providers", errorMessage: "Anbieter-Übersicht konnte nicht geladen werden." },
  async () => {
    const [providers, sourceModules] = await Promise.all([
      getProvidersOverview(),
      getSourceModulesOverview(),
    ]);
    return NextResponse.json({ providers, sourceModules });
  }
);
