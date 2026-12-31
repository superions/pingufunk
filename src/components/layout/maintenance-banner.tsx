"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { ShieldAlert } from "lucide-react";

/**
 * Global maintenance-mode banner rendered across all authenticated routes whenever
 * `PINGUFUNK_WRITES_ENABLED=0` (`/api/health?mode=ready` reports `writesEnabled === false`).
 */
export function MaintenanceBanner() {
  const pathname = usePathname();
  const [maintenance, setMaintenance] = useState(false);

  useEffect(() => {
    if (pathname === "/login") {
      setMaintenance(false);
      return;
    }
    const controller = new AbortController();
    void fetch("/api/health?mode=ready", { cache: "no-store", signal: controller.signal })
      .then((res) => res.json().catch(() => null))
      .then((body: { writesEnabled?: unknown } | null) => {
        if (!controller.signal.aborted && body && typeof body.writesEnabled === "boolean") {
          setMaintenance(!body.writesEnabled);
        }
      })
      .catch(() => {
        /* Ignore transient health-probe failures; write APIs remain enforced server-side. */
      });
    return () => controller.abort();
  }, [pathname]);

  if (!maintenance || pathname === "/login") return null;

  return (
    <output
      aria-live="polite"
      className="flex items-center gap-2.5 border-b border-status-warning-border bg-status-warning-surface px-4 py-2 text-xs font-medium text-status-warning"
    >
      <ShieldAlert className="h-4 w-4 shrink-0" />
      <span>
        Wartungsmodus aktiv (<code>PINGUFUNK_WRITES_ENABLED=0</code>) — Schreibvorgänge, Downloads
        und Hintergrund-Syncs sind pausiert.
      </span>
    </output>
  );
}
