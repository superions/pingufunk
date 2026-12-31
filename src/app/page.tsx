"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import packageJson from "../../package.json";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Download, Search, ArrowRight, RefreshCw, Clock } from "lucide-react";
import { formatSize, formatDateShort } from "@/lib/formatters";
import { apiFetch } from "@/lib/api-client";
import { getStatusBadge } from "@/components/shared/status-badge";
import { useLiveEvents } from "@/hooks/use-live-events";
import { formatExpiryBadge } from "@/lib/expiry-format";
import { parseSystemInformation, type SystemInformation } from "@/lib/system-information";
import type { InventoryAvailabilityResponse } from "@/orchestration/availability";

interface QueueSlot {
  nzo_id: string;
  filename: string;
  status: string;
  percentage: string;
  timeleft: string;
  mb: string;
  mbleft: string;
  speed: string;
}

interface HistorySlot {
  nzo_id: string;
  name: string;
  status: string;
  completed: number;
  bytes: number;
}

interface ExpiringPreviewItem {
  id: string;
  kind: "Serie" | "Film";
  title: string;
  earliestAvailableUntil: string;
  searchHref: string;
}

function formatQueueTransferSummary(item: QueueSlot): string {
  const status = item.status.toLowerCase();
  if (status === "queued") return "Wartet in Warteschlange";
  if (status === "paused") return "Pausiert";
  if (status === "extracting" || status === "converting") return "Wird konvertiert";
  const speed = item.speed?.trim();
  const eta = item.timeleft?.trim();
  const hasRealEta = Boolean(eta && eta !== "0:00:00");
  if (speed && hasRealEta) return `${speed} · ${eta} verbleibend`;
  if (speed) return speed;
  if (hasRealEta) return `${eta} verbleibend`;
  return "Läuft...";
}

export default function Dashboard() {
  const [queue, setQueue] = useState<QueueSlot[]>([]);
  const [history, setHistory] = useState<HistorySlot[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [expiringItems, setExpiringItems] = useState<ExpiringPreviewItem[]>([]);
  const [systemInfo, setSystemInfo] = useState<SystemInformation | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [visible, setVisible] = useState(true);

  const fetchSystemSummary = useCallback(async () => {
    try {
      const raw = await apiFetch<unknown>("/api/system", { timeoutMs: 5_000 });
      const parsed = parseSystemInformation(raw);
      if (parsed) setSystemInfo(parsed);
    } catch {
      /* System summary strip is best-effort and never blocks dashboard rendering. */
    }
  }, []);

  const fetchExpiring = useCallback(async () => {
    try {
      const data = await apiFetch<InventoryAvailabilityResponse>(
        "/api/inventory?expiringWithinDays=7"
      );
      const merged: ExpiringPreviewItem[] = [
        ...(data.series ?? [])
          .filter((item): item is typeof item & { earliestAvailableUntil: string } =>
            Boolean(item.earliestAvailableUntil)
          )
          .map((item) => ({
            id: `series-${item.tvdbId}`,
            kind: "Serie" as const,
            title: item.title,
            earliestAvailableUntil: item.earliestAvailableUntil,
            searchHref: item.searchHref,
          })),
        ...(data.movies ?? [])
          .filter((item): item is typeof item & { earliestAvailableUntil: string } =>
            Boolean(item.earliestAvailableUntil)
          )
          .map((item) => ({
            id: `movie-${item.tmdbId}`,
            kind: "Film" as const,
            title: item.title,
            earliestAvailableUntil: item.earliestAvailableUntil,
            searchHref: item.searchHref,
          })),
      ]
        .sort((a, b) => Date.parse(a.earliestAvailableUntil) - Date.parse(b.earliestAvailableUntil))
        .slice(0, 5);
      setExpiringItems(merged);
    } catch {
      /* Expiring preview is best-effort and never blocks dashboard rendering. */
    }
  }, []);

  const fetchData = useCallback(async () => {
    try {
      const data = await apiFetch<{
        queue?: { slots?: QueueSlot[] };
        history?: { slots?: HistorySlot[]; noofslots?: number };
      }>("/api/downloads?queueLimit=10&historyLimit=5");
      const historySlots = data?.history?.slots || [];
      setQueue(data?.queue?.slots || []);
      setHistory(historySlots.slice(0, 5));
      setHistoryTotal(
        typeof data?.history?.noofslots === "number" ? data.history.noofslots : historySlots.length
      );
      setLoadError(null);
    } catch {
      setLoadError("Download-Status konnte nicht geladen werden. Bitte erneut versuchen.");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchData();
    void fetchExpiring();
    void fetchSystemSummary();
    const onVisibility = () => {
      const next = document.visibilityState === "visible";
      setVisible(next);
      if (next) void fetchData();
    };
    setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [fetchData, fetchExpiring, fetchSystemSummary]);

  const sseConnected = useLiveEvents({
    enabled: visible,
    onQueueUpdated: () => {
      void fetchData();
    },
  });

  useEffect(() => {
    if (!visible) return;
    const interval = setInterval(
      () => {
        void fetchData();
      },
      sseConnected ? 30_000 : 5_000
    );
    return () => clearInterval(interval);
  }, [visible, sseConnected, fetchData]);

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Dashboard</h1>
          <p className="text-muted-foreground text-sm">Willkommen bei Pingufunk</p>
        </div>
        <Badge variant="outline" className="text-xs">
          v{packageJson.version}
        </Badge>
      </div>

      {/* Best-effort operational system strip */}
      {systemInfo && (
        <div
          aria-label="Betriebsstatus"
          className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/30 px-4 py-2.5 text-xs"
        >
          <Badge variant={systemInfo.runtime.writesEnabled ? "secondary" : "destructive"}>
            {systemInfo.runtime.writesEnabled ? "Schreibbetrieb aktiv" : "Wartungsmodus"}
          </Badge>
          <Badge variant="outline">
            Worker:{" "}
            {systemInfo.runtime.worker.state === "disabled"
              ? "deaktiviert"
              : systemInfo.runtime.worker.state === "idle"
                ? "wartend"
                : systemInfo.runtime.worker.state === "paused"
                  ? "pausiert"
                  : "aktiv"}
          </Badge>
          <Badge variant="outline">
            DB: {systemInfo.database.provider === "postgresql" ? "PostgreSQL" : "SQLite"}
          </Badge>
          {systemInfo.catalogue && (
            <Badge variant="outline">
              Katalog: {systemInfo.catalogue.itemCount.toLocaleString("de-DE")} Einträge
            </Badge>
          )}
          {systemInfo.inventory &&
            (systemInfo.inventory.sonarr.enabled || systemInfo.inventory.radarr.enabled) && (
              <Badge variant="outline">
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
              </Badge>
            )}
        </div>
      )}

      {/* Quick Actions */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Link href="/search">
          <Card className="hover:bg-accent/50 transition-colors cursor-pointer h-full">
            <CardContent className="p-4 flex items-center gap-4">
              <div className="w-12 h-12 bg-primary/10 rounded-lg flex items-center justify-center">
                <Search className="w-6 h-6 text-primary" />
              </div>
              <div className="flex-1">
                <h3 className="font-medium">Mediathek durchsuchen</h3>
                <p className="text-sm text-muted-foreground">Finde Sendungen in der Mediathek</p>
              </div>
              <ArrowRight className="w-5 h-5 text-muted-foreground" />
            </CardContent>
          </Card>
        </Link>
        <Link href="/downloads">
          <Card className="hover:bg-accent/50 transition-colors cursor-pointer h-full">
            <CardContent className="p-4 flex items-center gap-4">
              <div className="w-12 h-12 bg-primary/10 rounded-lg flex items-center justify-center">
                <Download className="w-6 h-6 text-primary" />
              </div>
              <div className="flex-1">
                <h3 className="font-medium">Downloads verwalten</h3>
                <p className="text-sm text-muted-foreground">
                  {queue.length} aktiv, {historyTotal} in History
                </p>
              </div>
              <ArrowRight className="w-5 h-5 text-muted-foreground" />
            </CardContent>
          </Card>
        </Link>
      </div>

      {/* Expiring Soon Radar */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <CardTitle className="text-lg flex items-center gap-2">
              <Clock className="w-4 h-4 text-amber-600 dark:text-amber-400" />
              Läuft bald ab (≤ 7 Tage)
            </CardTitle>
            <Link
              href="/shows?expiring=7"
              className={buttonVariants({ variant: "ghost", size: "sm" })}
            >
              Bestand öffnen
              <ArrowRight className="w-4 h-4 ml-1" />
            </Link>
          </div>
        </CardHeader>
        <CardContent>
          {expiringItems.length === 0 ? (
            <p className="text-muted-foreground text-center py-4 text-sm">
              Keine fehlenden Sonarr-/Radarr-Titel laufen in den nächsten 7 Tagen ab.
            </p>
          ) : (
            <div className="space-y-2">
              {expiringItems.map((item) => {
                const expiry = formatExpiryBadge(item.earliestAvailableUntil);
                return (
                  <Link
                    key={item.id}
                    href={item.searchHref}
                    className="flex items-center justify-between gap-3 p-2 hover:bg-muted/50 rounded-lg transition-colors"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Badge variant="outline" className="text-xs shrink-0">
                        {item.kind}
                      </Badge>
                      <span className="truncate font-medium text-sm">{item.title}</span>
                    </div>
                    {expiry && (
                      <Badge variant="destructive" className="shrink-0 text-xs">
                        {expiry.label}
                      </Badge>
                    )}
                  </Link>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Active Downloads */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <CardTitle className="text-lg">Aktive Downloads</CardTitle>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Downloads aktualisieren"
              onClick={() => void fetchData()}
            >
              <RefreshCw className="w-4 h-4" />
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {loadError && (
            <p role="alert" className="text-sm text-destructive mb-3">
              {loadError}
            </p>
          )}
          {isLoading ? (
            <p className="text-muted-foreground text-center py-4">Laden...</p>
          ) : queue.length === 0 ? (
            <p className="text-muted-foreground text-center py-4">Keine aktiven Downloads</p>
          ) : (
            <div className="space-y-3">
              {queue.map((item) => (
                <div
                  key={item.nzo_id}
                  className="flex items-center gap-4 p-3 bg-muted/50 rounded-lg"
                >
                  <div className="flex-1 min-w-0">
                    <p className="font-medium truncate">{item.filename}</p>
                    <div className="flex items-center gap-2 mt-1">
                      {getStatusBadge(item.status)}
                      <span className="text-xs text-muted-foreground">
                        {formatQueueTransferSummary(item)}
                      </span>
                    </div>
                  </div>
                  <div className="text-right">
                    <p className="font-medium">{item.percentage}%</p>
                    <p className="text-xs text-muted-foreground">{item.mb} MB</p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Recent Activity */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <CardTitle className="text-lg">Letzte Aktivitäten</CardTitle>
            <Link href="/downloads" className={buttonVariants({ variant: "ghost", size: "sm" })}>
              Alle anzeigen
              <ArrowRight className="w-4 h-4 ml-1" />
            </Link>
          </div>
        </CardHeader>
        <CardContent>
          {history.length === 0 ? (
            <p className="text-muted-foreground text-center py-4">Keine Downloads in der History</p>
          ) : (
            <div className="space-y-2">
              {history.map((item) => (
                <div
                  key={item.nzo_id}
                  className="flex items-center justify-between p-2 hover:bg-muted/50 rounded-lg"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    {getStatusBadge(item.status)}
                    <span className="truncate">{item.name}</span>
                  </div>
                  <div className="text-sm text-muted-foreground whitespace-nowrap ml-2">
                    {formatDateShort(item.completed)} - {formatSize(item.bytes)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
