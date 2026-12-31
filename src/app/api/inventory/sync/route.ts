import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import { getInventorySyncStatus, syncArrInventory } from "@/inventory/sync";

export const GET = withApiHandler(
  { scope: "Inventory", errorMessage: "Bestandsstatus derzeit nicht verfügbar." },
  async () => NextResponse.json(await getInventorySyncStatus())
);

export const POST = withApiHandler(
  {
    scope: "Inventory",
    csrf: true,
    requireWrites: true,
    errorMessage: "Bestands-Synchronisation fehlgeschlagen.",
  },
  async () => NextResponse.json(await syncArrInventory())
);
