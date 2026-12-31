"use client";

import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatSize } from "@/lib/formatters";
import type { SystemInformation } from "@/lib/system-information";
import { ConfigBackupCard } from "./config-backup-card";

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

interface SystemInfoCardProps {
  systemInfo: SystemInformation | null;
  systemError: string | null;
  isReadingSystem: boolean;
  onRefresh: () => void;
}

export function SystemInfoCard({
  systemInfo,
  systemError,
  isReadingSystem,
  onRefresh,
}: SystemInfoCardProps) {
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle as="h2">System-Informationen</CardTitle>
          <Button
            variant="ghost"
            size="sm"
            onClick={onRefresh}
            disabled={isReadingSystem}
            aria-label="Systeminformationen aktualisieren"
          >
            <RefreshCw className={`w-4 h-4 ${isReadingSystem ? "animate-spin" : ""}`} />
          </Button>
        </CardHeader>
        <CardContent className="space-y-6">
          {systemError && (
            <p role="alert" className="text-sm text-status-error">
              {systemError}
            </p>
          )}
          {isReadingSystem && (
            <output className="block text-sm text-muted-foreground">
              Systeminformationen werden geprüft…
            </output>
          )}
          {systemInfo && (
            <output className="block space-y-1 text-sm">
              <p>
                Liveness: Prozess antwortet. DB/Schema:{" "}
                {systemInfo.runtime.schema.ready
                  ? "kompatibel (kurz gecachte Leseprüfung)"
                  : "unbestätigt"}
                .
              </p>
              <p>
                Schreibbetrieb:{" "}
                {systemInfo.runtime.writesEnabled ? "freigegeben" : "Maintenance / gesperrt"}.
                Prozesslokaler Worker:{" "}
                {systemInfo.runtime.worker.state === "disabled"
                  ? "deaktiviert"
                  : systemInfo.runtime.worker.state === "idle"
                    ? "wartend"
                    : systemInfo.runtime.worker.state === "paused"
                      ? "pausiert"
                      : "Verarbeitung aktiv"}
                .
              </p>
              <p className="text-muted-foreground">
                Dies ist kein prozessübergreifender Besitz- oder Arr-Importnachweis.
              </p>
            </output>
          )}

          <div>
            <h3 className="text-sm font-medium mb-3">Versionen</h3>
            <div className="grid grid-cols-2 md:grid-cols-6 gap-4 tabular-nums">
              <div>
                <p className="text-xs text-muted-foreground">Pingufunk</p>
                <p className="font-medium">{systemInfo?.version.app ?? "..."}</p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Node.js</p>
                <p className="font-medium">{systemInfo?.version.node || "..."}</p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">FFmpeg</p>
                <p className="font-medium">
                  {systemInfo?.version.ffmpeg ? (
                    <span className="text-status-success">{systemInfo.version.ffmpeg}</span>
                  ) : systemInfo ? (
                    <span className="text-status-error">
                      {systemInfo.capabilities.ffmpeg.state === "missing"
                        ? "Nicht gefunden"
                        : systemInfo.capabilities.ffmpeg.state === "timeout"
                          ? "Zeitlimit"
                          : "Unbestätigt"}
                    </span>
                  ) : (
                    "..."
                  )}
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">ffprobe</p>
                <p className="font-medium">
                  {systemInfo?.capabilities.ffprobe.version ||
                    (systemInfo
                      ? systemInfo.capabilities.ffprobe.state === "missing"
                        ? "Nicht gefunden"
                        : systemInfo.capabilities.ffprobe.state === "timeout"
                          ? "Zeitlimit"
                          : "Unbestätigt"
                      : "...")}
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">yt-dlp</p>
                <p className="font-medium">
                  {systemInfo?.version.ytdlp ? (
                    <span className="text-status-success">{systemInfo.version.ytdlp}</span>
                  ) : systemInfo ? (
                    <span className="text-status-error">
                      {systemInfo.capabilities.ytdlp.state === "missing"
                        ? "Nicht gefunden"
                        : systemInfo.capabilities.ytdlp.state === "timeout"
                          ? "Zeitlimit"
                          : "Unbestätigt"}
                    </span>
                  ) : (
                    "..."
                  )}
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Uptime</p>
                <p className="font-medium">
                  {systemInfo ? formatUptime(systemInfo.uptime) : "..."}
                </p>
              </div>
            </div>
          </div>

          <div>
            <h3 className="text-sm font-medium mb-3">Datenbank</h3>
            <p className="text-xs text-muted-foreground mb-3">
              Historische TVDB-Zeilen sind kein aktiver Metadaten-Cache.
            </p>
            <div className="grid grid-cols-2 md:grid-cols-5 gap-4 tabular-nums">
              <div>
                <p className="text-xs text-muted-foreground">Provider</p>
                <p className="font-medium">
                  {systemInfo
                    ? systemInfo.database.provider === "postgresql"
                      ? "PostgreSQL"
                      : "SQLite"
                    : "..."}
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Größe</p>
                <p className="font-medium">
                  {systemInfo ? formatSize(systemInfo.database.sizeBytes) : "..."}
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Historische Shows</p>
                <p className="font-medium">{systemInfo?.database.shows ?? "..."}</p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Historische Episoden</p>
                <p className="font-medium">{systemInfo?.database.episodes ?? "..."}</p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Einstellungen</p>
                <p className="font-medium">{systemInfo?.database.configEntries ?? "..."}</p>
              </div>
            </div>
          </div>

          <div>
            <h3 className="text-sm font-medium mb-3">Downloads</h3>
            <div className="grid grid-cols-3 gap-4 tabular-nums">
              <div>
                <p className="text-xs text-muted-foreground">Abgeschlossen</p>
                <p className="font-medium text-status-success">
                  {systemInfo?.downloads.completed ?? "..."}
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">In Warteschlange</p>
                <p className="font-medium text-status-info">
                  {systemInfo?.downloads.inQueue ?? "..."}
                </p>
              </div>
              <div>
                <p className="text-xs text-muted-foreground">Fehlgeschlagen</p>
                <p className="font-medium text-status-error">
                  {systemInfo?.downloads.failed ?? "..."}
                </p>
              </div>
            </div>
          </div>
        </CardContent>
      </Card>
      <ConfigBackupCard databaseProvider={systemInfo?.database.provider} />
    </div>
  );
}
