"use client";

import { useState } from "react";
import { Gauge, Layers } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface TransportLanesStatus {
  mp4: { active: number; limit: number };
  hls: { active: number; limit: number };
  youtube: { active: number; limit: number };
}

const LANE_LABELS: ReadonlyArray<{ key: keyof TransportLanesStatus; label: string }> = [
  { key: "mp4", label: "MP4" },
  { key: "hls", label: "HLS" },
  { key: "youtube", label: "YouTube" },
];

const SPEED_PRESETS: ReadonlyArray<{ label: string; value: string; kbps: number }> = [
  { label: "Unbegrenzt", value: "0", kbps: 0 },
  { label: "1 MB/s", value: "1024", kbps: 1024 },
  { label: "2 MB/s", value: "2048", kbps: 2048 },
  { label: "5 MB/s", value: "5120", kbps: 5120 },
  { label: "10 MB/s", value: "10240", kbps: 10240 },
];

function formatActiveLimit(kbpsRaw: string): string {
  const kbps = Number.parseInt(kbpsRaw, 10);
  if (!Number.isFinite(kbps) || kbps <= 0) return "Unbegrenzt";
  if (kbps >= 1024 && kbps % 1024 === 0) return `${kbps / 1024} MB/s`;
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(1)} MB/s`;
  return `${kbps} KB/s`;
}

interface LaneStatusStripProps {
  lanes: TransportLanesStatus;
  speedlimit: string;
  writesEnabled: boolean;
  busyGlobal: boolean;
  onSetSpeedLimit: (value: string) => void;
}

/**
 * Displays active vs. configured concurrency per transport lane (MP4/HLS/YouTube)
 * alongside live quick-throttle presets and a custom KB/s speed limit control.
 */
export function LaneStatusStrip({
  lanes,
  speedlimit,
  writesEnabled,
  busyGlobal,
  onSetSpeedLimit,
}: LaneStatusStripProps) {
  const [customKbps, setCustomKbps] = useState("");
  const currentKbps = Number.parseInt(speedlimit, 10) || 0;
  const disabled = !writesEnabled || busyGlobal;

  const applyCustom = () => {
    const trimmed = customKbps.trim();
    if (!/^\d{1,7}$/.test(trimmed)) return;
    onSetSpeedLimit(trimmed);
    setCustomKbps("");
  };

  return (
    <section
      aria-label="Transport-Lanes und Bandbreitenlimit"
      className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-card px-4 py-3 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground">
          <Layers className="h-3.5 w-3.5" />
          Transport-Lanes:
        </span>
        {LANE_LABELS.map(({ key, label }) => {
          const lane = lanes[key];
          const saturated = lane.limit > 0 && lane.active >= lane.limit;
          const variant = saturated ? "warning" : lane.active > 0 ? "info" : "outline";
          return (
            <Badge key={key} variant={variant} className="tabular-nums font-medium">
              {label}: {lane.active}/{lane.limit}
            </Badge>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground">
          <Gauge className="h-3.5 w-3.5" />
          Limit:
        </span>
        <Badge variant={currentKbps > 0 ? "info" : "outline"} className="tabular-nums">
          {formatActiveLimit(speedlimit)}
        </Badge>
        <div className="flex flex-wrap items-center gap-1">
          {SPEED_PRESETS.map((preset) => {
            const active = currentKbps === preset.kbps;
            return (
              <Button
                key={preset.value}
                type="button"
                size="xs"
                variant={active ? "default" : "outline"}
                disabled={disabled}
                aria-pressed={active}
                onClick={() => onSetSpeedLimit(preset.value)}
              >
                {preset.label}
              </Button>
            );
          })}
        </div>
        <div className="flex items-center gap-1">
          <Input
            aria-label="Eigenes Bandbreitenlimit in KB/s"
            placeholder="KB/s"
            inputMode="numeric"
            value={customKbps}
            disabled={disabled}
            onChange={(event) => setCustomKbps(event.target.value.replace(/[^\d]/g, ""))}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                applyCustom();
              }
            }}
            className="h-7 w-20 px-2 text-xs tabular-nums"
          />
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={disabled || !customKbps.trim()}
            onClick={applyCustom}
          >
            Setzen
          </Button>
        </div>
      </div>
    </section>
  );
}
