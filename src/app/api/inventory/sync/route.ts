import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { getInventorySyncStatus, syncArrInventory } from "@/inventory/sync";

export const GET = withApiHandler(
  { scope: "Inventory", errorMessage: "Inventory status unavailable" },
  async () => NextResponse.json(await getInventorySyncStatus())
);

export const POST = withApiHandler(
  {
    scope: "Inventory",
    csrf: true,
    requireWrites: true,
    maintenanceMessage: "Maintenance: writes disabled",
    errorMessage: "Inventory sync failed",
  },
  async () => NextResponse.json(await syncArrInventory())
);
