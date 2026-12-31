"use client";

import { HardDrive, Pause, Play } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ProgressBar } from "@/components/shared/progress-bar";
import { getLiveStatusLabel, useLiveEventsStatus } from "@/contexts/live-events-context";
import { useLocale } from "@/contexts/locale-context";

export interface UiQueueSummary {
  status: "Downloading" | "Paused" | "Idle";
  paused: boolean;
  speed: string;
  mb: string;
  mbleft: string;
  diskspace1: string;
  diskspacetotal1: string;
  diskspace2?: string;
  diskspacetotal2?: string;
}

function parseGb(raw: string | undefined): number {
  if (!raw) return 0;
  const num = Number.parseFloat(raw);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

/**
 * Top status bar for `/downloads`: global pause banner (without interactive buttons nested in
 * `<output>`), queue throughput summary, and both target (`diskspace2`) and distinct temp
 * (`diskspace1`) disk metrics. Global maintenance notice is owned by `MaintenanceBanner`.
 */
export function QueueStatusHeader({
  summary,
  writesEnabled,
  busyGlobal,
  sseConnected,
  onToggleGlobalPause,
}: {
  summary: UiQueueSummary;
  writesEnabled: boolean;
  busyGlobal: boolean;
  sseConnected: boolean;
  onToggleGlobalPause: (pause: boolean) => void;
}) {
  const { locale } = useLocale();
  const { status: liveStatus } = useLiveEventsStatus();
  const hasDest = parseGb(summary.diskspacetotal2) > 0;
  const destFreeGb = hasDest ? parseGb(summary.diskspace2) : parseGb(summary.diskspace1);
  const destTotalGb = hasDest ? parseGb(summary.diskspacetotal2) : parseGb(summary.diskspacetotal1);
  const destUsedPct =
    destTotalGb > 0
      ? Math.min(100, Math.max(0, Math.round(((destTotalGb - destFreeGb) / destTotalGb) * 100)))
      : 0;
  const lowDisk = destTotalGb > 0 && destFreeGb < 2;

  const tempFreeGb = parseGb(summary.diskspace1);
  const tempTotalGb = parseGb(summary.diskspacetotal1);
  const distinctTempVolume =
    hasDest &&
    tempTotalGb > 0 &&
    (Math.abs(tempTotalGb - destTotalGb) > 0.05 || Math.abs(tempFreeGb - destFreeGb) > 0.05);

  const liveBadgeLabel = sseConnected ? "Live (SSE)" : getLiveStatusLabel(liveStatus, locale);

  return (
    <div className="space-y-3">
      {summary.paused && (
        <section
          aria-label="Pausierte Download-Queue"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-status-warning-border bg-status-warning-surface px-4 py-3 text-sm text-status-warning"
        >
          <div className="flex items-center gap-2">
            <Pause className="w-4 h-4 shrink-0" />
            <span>
              <strong>Queue ist pausiert.</strong> Wartende Aufträge starten erst wieder nach dem
              Fortsetzen.
            </span>
          </div>
          <Button
            size="sm"
            variant="default"
            disabled={!writesEnabled || busyGlobal}
            onClick={() => onToggleGlobalPause(false)}
          >
            <Play className="w-4 h-4" />
            Queue fortsetzen
          </Button>
        </section>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 rounded-lg border bg-card p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">Queue-Status</p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge
                variant={
                  summary.status === "Downloading"
                    ? "info"
                    : summary.paused
                      ? "warning"
                      : "secondary"
                }
              >
                {summary.status === "Downloading"
                  ? "Aktiv"
                  : summary.status === "Paused"
                    ? "Pausiert"
                    : "Bereit"}
              </Badge>
              <Badge variant={sseConnected ? "success" : "outline"} className="text-xs font-normal">
                {liveBadgeLabel}
              </Badge>
            </div>
          </div>
          <Button
            variant={summary.paused ? "default" : "outline"}
            size="sm"
            disabled={!writesEnabled || busyGlobal}
            onClick={() => onToggleGlobalPause(!summary.paused)}
          >
            {summary.paused ? (
              <>
                <Play className="w-4 h-4" />
                Fortsetzen
              </>
            ) : (
              <>
                <Pause className="w-4 h-4" />
                Pausieren
              </>
            )}
          </Button>
        </div>

        <div className="space-y-1 tabular-nums">
          <p className="text-xs text-muted-foreground">Transfer</p>
          <p className="text-sm font-medium">
            {summary.speed || "0 B/s"} · {summary.mbleft} MB verbleibend
          </p>
          <p className="text-xs text-muted-foreground">Gesamt in Queue: {summary.mb} MB</p>
        </div>

        <div className="space-y-1.5 tabular-nums">
          <div className="flex items-center justify-between text-xs">
            <span className="inline-flex items-center gap-1 text-muted-foreground">
              <HardDrive className="w-3.5 h-3.5" />
              Zielspeicher
            </span>
            <span className={lowDisk ? "font-medium text-status-error" : "text-muted-foreground"}>
              {destTotalGb > 0
                ? `${destFreeGb.toFixed(1)} / ${destTotalGb.toFixed(1)} GB frei`
                : "unbekannt"}
            </span>
          </div>
          <ProgressBar
            value={destUsedPct}
            variant={lowDisk ? "error" : destUsedPct >= 90 ? "warning" : "default"}
            ariaLabel="Belegung Zielspeicher"
          />
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            {destTotalGb > 0 && <span>{destUsedPct}% belegt</span>}
            {distinctTempVolume && (
              <span>
                Temp-Speicher: {tempFreeGb.toFixed(1)} / {tempTotalGb.toFixed(1)} GB frei
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
