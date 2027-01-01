"use client";

import { usePathname } from "next/navigation";
import { AlertTriangle } from "lucide-react";
import { useSettings } from "@/contexts/settings-context";

/**
 * Global non-intrusive maintenance banner rendered across pages whenever the server
 * runs with `PINGUFUNK_WRITES_ENABLED=0` (read-only maintenance mode).
 * Hidden on `/login` and on `/downloads` (which renders its own queue-specific notice).
 */
export function MaintenanceBanner() {
  const pathname = usePathname();
  const { writesEnabled } = useSettings();

  if (writesEnabled || pathname === "/login" || pathname === "/downloads") {
    return null;
  }

  return (
    <output className="flex items-center gap-2.5 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-xs md:text-sm text-foreground">
      <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
      <span>
        <strong>Wartungsmodus aktiv:</strong> Schreibvorgänge sind serverseitig gesperrt (
        <code>PINGUFUNK_WRITES_ENABLED=0</code>). Leseansichten und Dry-Run-Diagnosen bleiben
        verfügbar.
      </span>
    </output>
  );
}
