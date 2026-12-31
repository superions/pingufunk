"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import packageJson from "../../package.json";
import { ArrowRight, Clock, Download, Search, Wand2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/shared/page-header";
import { getStatusBadge } from "@/components/shared/status-badge";
import { useToast } from "@/components/shared/toast-provider";
import { useOptionalSettings } from "@/contexts/settings-context";
import { useLiveEvents } from "@/hooks/use-live-events";
import { apiFetch } from "@/lib/api-client";
import { formatExpiryBadge } from "@/lib/expiry-format";
import { formatSize, formatDateShort } from "@/lib/formatters";
import { parseSystemInformation, type SystemInformation } from "@/lib/system-information";
import type { InventoryAvailabilityResponse } from "@/orchestration/availability";
import { ActiveDownloadsCard, type DashboardQueueSlot } from "./_components/active-downloads-card";
import { OpsHealthPanel, type ProviderOverviewPayload } from "./_components/ops-health-panel";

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

export default function Dashboard() {
  const settingsCtx = useOptionalSettings();
  const { pushToast } = useToast();
  const [queue, setQueue] = useState<DashboardQueueSlot[]>([]);
  const [history, setHistory] = useState<HistorySlot[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [writesEnabled, setWritesEnabled] = useState(true);
  const [expiringItems, setExpiringItems] = useState<ExpiringPreviewItem[]>([]);
  const [systemInfo, setSystemInfo] = useState<SystemInformation | null>(null);
  const [providers, setProviders] = useState<ProviderOverviewPayload | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);
  const [visible, setVisible] = useState(true);

  const fetchSystemSummary = useCallback(async () => {
    try {
      const parsed = parseSystemInformation(
        await apiFetch<unknown>("/api/system", { timeoutMs: 5_000 })
      );
      if (parsed) setSystemInfo(parsed);
    } catch {
      /* System summary strip is best-effort and never blocks dashboard rendering. */
    }
  }, []);

  const fetchProvidersSummary = useCallback(async () => {
    try {
      const raw = await apiFetch<ProviderOverviewPayload>("/api/providers", { timeoutMs: 5_000 });
      if (raw && Array.isArray(raw.sourceModules)) setProviders(raw);
    } catch {
      /* Provider status strip is best-effort. */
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
        queue?: { slots?: DashboardQueueSlot[] };
        history?: { slots?: HistorySlot[]; noofslots?: number };
        writesEnabled?: boolean;
      }>("/api/downloads?queueLimit=10&historyLimit=5");
      const historySlots = data?.history?.slots || [];
      setQueue(data?.queue?.slots || []);
      setHistory(historySlots.slice(0, 5));
      setHistoryTotal(
        typeof data?.history?.noofslots === "number" ? data.history.noofslots : historySlots.length
      );
      setWritesEnabled(data?.writesEnabled !== false);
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
    void fetchProvidersSummary();
    const onVisibility = () => {
      const next = document.visibilityState === "visible";
      setVisible(next);
      if (next) void fetchData();
    };
    setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [fetchData, fetchExpiring, fetchSystemSummary, fetchProvidersSummary]);

  const sseConnected = useLiveEvents({ enabled: visible, onQueueUpdated: () => void fetchData() });

  useEffect(() => {
    if (!visible) return;
    const interval = setInterval(() => void fetchData(), sseConnected ? 30_000 : 5_000);
    return () => clearInterval(interval);
  }, [visible, sseConnected, fetchData]);

  const runQuickAction = async (id: string, body: Record<string, unknown>, successMsg: string) => {
    setPendingActionId(id);
    try {
      const res = await apiFetch<{ status?: boolean; error?: string }>("/api/downloads", {
        method: "POST",
        body,
      });
      if (!res?.status) throw new Error(res?.error || "Aktion fehlgeschlagen.");
      pushToast({ title: successMsg, variant: "success" });
      await fetchData();
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : "Aktion fehlgeschlagen.",
        variant: "error",
      });
    } finally {
      setPendingActionId(null);
    }
  };

  const setupIncomplete = settingsCtx?.settings?.["system.setupComplete"] === "false";
  const arrDisabled =
    systemInfo?.inventory !== undefined &&
    !systemInfo.inventory.sonarr.enabled &&
    !systemInfo.inventory.radarr.enabled &&
    expiringItems.length === 0;

  return (
    <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-5">
      <PageHeader
        title="Dashboard"
        description="Betriebsstatus, aktive Downloads und Ablauf-Radar"
        actions={
          <Badge variant="outline" className="text-xs tabular-nums">
            v{packageJson.version}
          </Badge>
        }
      />

      {setupIncomplete && (
        <section
          aria-label="Erststart-Hinweis"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-status-info-border bg-status-info-surface px-4 py-3 text-sm"
        >
          <div className="flex items-center gap-2.5 text-status-info">
            <Wand2 className="h-4 w-4 shrink-0" />
            <span>
              <strong>Ersteinrichtung offen:</strong> Konfiguriere Download-Pfad, Sonarr/Radarr und
              Qualitätsregeln in wenigen Schritten.
            </span>
          </div>
          <Link href="/setup" className={buttonVariants({ size: "sm" })}>
            Setup starten
            <ArrowRight className="w-4 h-4" />
          </Link>
        </section>
      )}

      <OpsHealthPanel systemInfo={systemInfo} providers={providers} />

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Link href="/search">
          <Card className="hover:bg-accent/50 transition-colors cursor-pointer h-full">
            <CardContent className="p-4 flex items-center gap-4">
              <div className="w-11 h-11 bg-primary/10 rounded-lg flex items-center justify-center shrink-0">
                <Search className="w-5 h-5 text-primary" />
              </div>
              <div className="flex-1 min-w-0">
                <h2 className="font-medium text-sm">Mediathek durchsuchen</h2>
                <p className="text-xs text-muted-foreground">
                  Sendungen, Filme und YouTube-Kanäle gezielt finden
                </p>
              </div>
              <ArrowRight className="w-4 h-4 text-muted-foreground shrink-0" />
            </CardContent>
          </Card>
        </Link>
        <Link href="/downloads">
          <Card className="hover:bg-accent/50 transition-colors cursor-pointer h-full">
            <CardContent className="p-4 flex items-center gap-4">
              <div className="w-11 h-11 bg-primary/10 rounded-lg flex items-center justify-center shrink-0">
                <Download className="w-5 h-5 text-primary" />
              </div>
              <div className="flex-1 min-w-0">
                <h2 className="font-medium text-sm">Downloads verwalten</h2>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {queue.length} aktiv, {historyTotal} in History
                </p>
              </div>
              <ArrowRight className="w-4 h-4 text-muted-foreground shrink-0" />
            </CardContent>
          </Card>
        </Link>
      </div>

      {arrDisabled ? (
        <section
          aria-label="Ablauf-Radar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 px-4 py-3 text-xs text-muted-foreground"
        >
          <span className="inline-flex items-center gap-2">
            <Clock className="h-4 w-4 shrink-0" />
            Ablauf-Radar inaktiv: Sonarr und Radarr sind noch nicht verbunden.
          </span>
          <Link href="/setup" className={buttonVariants({ variant: "outline", size: "xs" })}>
            Im Setup verbinden
          </Link>
        </section>
      ) : (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <CardTitle as="h2" className="text-base flex items-center gap-2">
                <Clock className="w-4 h-4 text-status-warning" />
                Läuft bald ab (≤ 7 Tage)
              </CardTitle>
              <Link
                href="/shows?expiring=7"
                className={buttonVariants({ variant: "ghost", size: "sm" })}
              >
                Bestand öffnen
                <ArrowRight className="w-4 h-4" />
              </Link>
            </div>
          </CardHeader>
          <CardContent>
            {expiringItems.length === 0 ? (
              <p className="text-muted-foreground text-center py-3 text-sm">
                Keine fehlenden Sonarr-/Radarr-Titel laufen in den nächsten 7 Tagen ab.
              </p>
            ) : (
              <div className="space-y-1.5">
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
                        <Badge variant="error" className="shrink-0 text-xs tabular-nums">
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
      )}

      <ActiveDownloadsCard
        queue={queue}
        isLoading={isLoading}
        loadError={loadError}
        writesEnabled={writesEnabled}
        pendingActionId={pendingActionId}
        onRefresh={() => void fetchData()}
        onQuickAction={(id, body, msg) => void runQuickAction(id, body, msg)}
      />

      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <CardTitle as="h2" className="text-base">
              Letzte Aktivitäten
            </CardTitle>
            <Link
              href="/downloads?tab=history"
              className={buttonVariants({ variant: "ghost", size: "sm" })}
            >
              Alle anzeigen
              <ArrowRight className="w-4 h-4" />
            </Link>
          </div>
        </CardHeader>
        <CardContent>
          {history.length === 0 ? (
            <p className="text-muted-foreground text-center py-3 text-sm">
              Keine Downloads in der History
            </p>
          ) : (
            <div className="space-y-1.5">
              {history.map((item) => (
                <div
                  key={item.nzo_id}
                  className="flex items-center justify-between gap-3 p-2 hover:bg-muted/50 rounded-lg"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    {getStatusBadge(item.status)}
                    <span className="truncate text-sm" title={item.name}>
                      {item.name}
                    </span>
                  </div>
                  <div className="text-xs text-muted-foreground whitespace-nowrap tabular-nums">
                    {item.completed > 0 ? formatDateShort(item.completed) : "—"} ·{" "}
                    {item.bytes > 0 ? formatSize(item.bytes) : "—"}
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
