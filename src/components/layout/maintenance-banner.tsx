"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { ShieldAlert } from "lucide-react";
import { useOptionalLiveEventsContext } from "@/contexts/live-events-context";
import { useLocale } from "@/contexts/locale-context";

/**
 * Global maintenance-mode banner rendered across all authenticated routes whenever
 * `PINGUFUNK_WRITES_ENABLED=0` (`/api/health?mode=ready` reports `writesEnabled === false`).
 * Reuses the shared `LiveEventsProvider` readiness state when available to avoid duplicate probes.
 */
export function MaintenanceBanner() {
  const pathname = usePathname();
  const { t } = useLocale();
  const liveContext = useOptionalLiveEventsContext();
  const [standaloneMaintenance, setStandaloneMaintenance] = useState(false);

  useEffect(() => {
    if (liveContext !== null || pathname === "/login") {
      setStandaloneMaintenance(false);
      return;
    }
    const controller = new AbortController();
    void fetch("/api/health?mode=ready", { cache: "no-store", signal: controller.signal })
      .then((res) => res.json().catch(() => null))
      .then((body: { writesEnabled?: unknown } | null) => {
        if (!controller.signal.aborted && body && typeof body.writesEnabled === "boolean") {
          setStandaloneMaintenance(!body.writesEnabled);
        }
      })
      .catch(() => {
        /* Ignore transient health-probe failures; write APIs remain enforced server-side. */
      });
    return () => controller.abort();
  }, [liveContext, pathname]);

  const maintenance = liveContext !== null ? !liveContext.writesEnabled : standaloneMaintenance;
  if (!maintenance || pathname === "/login") return null;

  return (
    <output
      aria-live="polite"
      className="flex items-center gap-2.5 border-b border-status-warning-border bg-status-warning-surface px-4 py-2 text-xs font-medium text-status-warning"
    >
      <ShieldAlert className="h-4 w-4 shrink-0" />
      <span>
        {t("maintenance.bannerPrefix")} (<code>PINGUFUNK_WRITES_ENABLED=0</code>){" "}
        {t("maintenance.bannerSuffix")}
      </span>
    </output>
  );
}
