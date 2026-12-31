"use client";

import { AlertTriangle, CheckCircle2, Globe, Radio, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { LIVE_STATUS_LABELS, useLiveEventsStatus } from "@/contexts/live-events-context";
import type { SystemInformation } from "@/lib/system-information";

export interface ProviderOverviewPayload {
  providers: Array<{
    id: string;
    name: string;
    status: { enabled: boolean; healthy: boolean; message?: string };
  }>;
  sourceModules: Array<{
    id: string;
    name: string;
    supportsStreaming: boolean;
    status: { enabled: boolean; healthy: boolean; message?: string };
  }>;
}

interface OpsHealthPanelProps {
  systemInfo: SystemInformation | null;
  providers: ProviderOverviewPayload | null;
}

function workerLabel(state: SystemInformation["runtime"]["worker"]["state"]): string {
  switch (state) {
    case "disabled":
      return "deaktiviert";
    case "idle":
      return "wartend";
    case "paused":
      return "pausiert";
    default:
      return "aktiv";
  }
}

function formatShortTimestamp(iso: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
}

/**
 * Compact desktop operations strip surfacing catalogue errors, stale Arr snapshots,
 * background enrichment worker status, public URL, SSE connection state, and source module health.
 */
export function OpsHealthPanel({ systemInfo, providers }: OpsHealthPanelProps) {
  const { status: sseStatus } = useLiveEventsStatus();
  if (!systemInfo && !providers) return null;

  const staleApps: string[] = [];
  if (systemInfo?.inventory?.sonarr.enabled && systemInfo.inventory.sonarr.stale) {
    staleApps.push("Sonarr");
  }
  if (systemInfo?.inventory?.radarr.enabled && systemInfo.inventory.radarr.stale) {
    staleApps.push("Radarr");
  }
  const catalogueError = systemInfo?.catalogue?.lastError ?? null;
  const enrichment = systemInfo?.enrichment;
  const enrichmentTime = formatShortTimestamp(enrichment?.lastWarmRunAt ?? null);
  const unhealthyModules =
    providers?.sourceModules.filter((mod) => mod.status.enabled && !mod.status.healthy) ?? [];
  const enabledModulesCount =
    providers?.sourceModules.filter((mod) => mod.status.enabled).length ?? 0;

  return (
    <section aria-label="Betriebsstatus" className="rounded-lg border bg-card p-4 space-y-3">
      {systemInfo && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge variant={systemInfo.runtime.writesEnabled ? "success" : "error"}>
            {systemInfo.runtime.writesEnabled ? "Schreibbetrieb aktiv" : "Wartungsmodus"}
          </Badge>
          <Badge variant="outline">Worker: {workerLabel(systemInfo.runtime.worker.state)}</Badge>
          <Badge variant="outline">
            DB: {systemInfo.database.provider === "postgresql" ? "PostgreSQL" : "SQLite"}
          </Badge>
          {systemInfo.catalogue && (
            <Badge
              variant={catalogueError ? "warning" : "outline"}
              className="tabular-nums"
              title={catalogueError ?? undefined}
            >
              Katalog: {systemInfo.catalogue.itemCount.toLocaleString("de-DE")} Einträge
            </Badge>
          )}
          {systemInfo.inventory &&
            (systemInfo.inventory.sonarr.enabled || systemInfo.inventory.radarr.enabled) && (
              <Badge
                variant={staleApps.length > 0 ? "warning" : "outline"}
                className="tabular-nums"
              >
                Arr:{" "}
                {[
                  systemInfo.inventory.sonarr.enabled
                    ? `${systemInfo.inventory.sonarr.count} Serien`
                    : null,
                  systemInfo.inventory.radarr.enabled
                    ? `${systemInfo.inventory.radarr.count} Filme`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                {staleApps.length > 0 ? ` (${staleApps.join("/")} veraltet)` : ""}
              </Badge>
            )}
          <Badge variant={sseStatus === "connected" ? "success" : "outline"}>
            <Radio className="w-3 h-3 mr-1" />
            SSE: {LIVE_STATUS_LABELS[sseStatus]}
          </Badge>
          {systemInfo.publicUrl && (
            <Badge variant="outline" className="max-w-xs truncate" title={systemInfo.publicUrl}>
              <Globe className="w-3 h-3 mr-1 shrink-0" />
              <span className="truncate">{systemInfo.publicUrl}</span>
            </Badge>
          )}
        </div>
      )}

      {(catalogueError || staleApps.length > 0 || enrichment?.lastError) && (
        <div
          role="alert"
          className="space-y-1 rounded-md border border-status-warning-border bg-status-warning-surface px-3 py-2 text-xs text-status-warning"
        >
          {catalogueError && (
            <p className="flex items-start gap-2">
              <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
              <span>Katalog-Sync-Fehler: {catalogueError}</span>
            </p>
          )}
          {staleApps.length > 0 && (
            <p className="flex items-start gap-2">
              <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
              <span>
                Bestands-Snapshot veraltet ({staleApps.join(" & ")}). Sync unter Bestand oder
                Einstellungen ausführen.
              </span>
            </p>
          )}
          {enrichment?.lastError && (
            <p className="flex items-start gap-2">
              <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
              <span>Enrichment-Worker: {enrichment.lastError}</span>
            </p>
          )}
        </div>
      )}

      {(enrichment || providers) && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-2.5 text-xs text-muted-foreground">
          {enrichment && (
            <div className="flex flex-wrap items-center gap-2 tabular-nums">
              <span className="inline-flex items-center gap-1 font-medium text-foreground">
                <Sparkles className="h-3.5 w-3.5 text-status-info" />
                Enrichment:
              </span>
              <Badge variant={enrichment.running ? "info" : "outline"}>
                {enrichment.running ? "Aktiv" : "Bereit"}
              </Badge>
              <span>Queue: {enrichment.demandQueueSize}</span>
              {enrichment.lastWarmCandidateCount > 0 && (
                <span>
                  Warmup: {enrichment.lastWarmEnrichedCount}/{enrichment.lastWarmCandidateCount}
                  {enrichmentTime ? ` (${enrichmentTime})` : ""}
                </span>
              )}
            </div>
          )}

          {providers && providers.sourceModules.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 font-medium text-foreground mr-0.5">
                <CheckCircle2 className="h-3.5 w-3.5 text-status-success" />
                Sendermodule ({enabledModulesCount}/{providers.sourceModules.length}):
              </span>
              {providers.sourceModules.map((mod) => {
                const variant = !mod.status.enabled
                  ? "outline"
                  : mod.status.healthy
                    ? "success"
                    : "error";
                return (
                  <Badge
                    key={mod.id}
                    variant={variant}
                    className="text-[11px] font-normal"
                    title={mod.status.message || `${mod.name} (${mod.id})`}
                  >
                    {mod.id.toUpperCase()}
                  </Badge>
                );
              })}
              {unhealthyModules.length > 0 && (
                <span className="text-status-error font-medium">
                  ({unhealthyModules.length} gestört)
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
