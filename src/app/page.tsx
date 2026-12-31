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
import { useLocale } from "@/contexts/locale-context";
import { useOptionalSettings } from "@/contexts/settings-context";
import { useLiveEvents } from "@/hooks/use-live-events";
import { apiFetch } from "@/lib/api-client";
import { formatExpiryBadge } from "@/lib/expiry-format";
import { formatSize } from "@/lib/formatters";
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
  kind: "series" | "movie";
  title: string;
  earliestAvailableUntil: string;
  searchHref: string;
}

export default function Dashboard() {
  const { locale, t, formatDateShort } = useLocale();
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
            kind: "series" as const,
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
            kind: "movie" as const,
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
      setLoadError(t("dashboard.activeLoadError"));
    } finally {
      setIsLoading(false);
    }
  }, [t]);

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
      if (!res?.status) throw new Error(res?.error || t("common.actionFailed"));
      pushToast({ title: successMsg, variant: "success" });
      await fetchData();
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("common.actionFailed"),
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
        title={t("dashboard.title")}
        description={t("dashboard.description")}
        actions={
          <Badge variant="outline" className="text-xs tabular-nums">
            v{packageJson.version}
          </Badge>
        }
      />

      {setupIncomplete && (
        <section
          aria-label={t("dashboard.setupBannerAria")}
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-status-info-border bg-status-info-surface px-4 py-3 text-sm"
        >
          <div className="flex items-center gap-2.5 text-status-info">
            <Wand2 className="h-4 w-4 shrink-0" />
            <span>
              <strong>{t("dashboard.setupBannerTitle")}</strong> {t("dashboard.setupBannerBody")}
            </span>
          </div>
          <Link href="/setup" className={buttonVariants({ size: "sm" })}>
            {t("dashboard.setupBannerAction")}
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
                <h2 className="font-medium text-sm">{t("dashboard.quickSearchTitle")}</h2>
                <p className="text-xs text-muted-foreground">{t("dashboard.quickSearchDesc")}</p>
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
                <h2 className="font-medium text-sm">{t("dashboard.quickDownloadsTitle")}</h2>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {t("dashboard.quickDownloadsSummary", {
                    active: queue.length,
                    history: historyTotal,
                  })}
                </p>
              </div>
              <ArrowRight className="w-4 h-4 text-muted-foreground shrink-0" />
            </CardContent>
          </Card>
        </Link>
      </div>

      {arrDisabled ? (
        <section
          aria-label={t("dashboard.expiringAria")}
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 px-4 py-3 text-xs text-muted-foreground"
        >
          <span className="inline-flex items-center gap-2">
            <Clock className="h-4 w-4 shrink-0" />
            {t("dashboard.expiringInactive")}
          </span>
          <Link href="/setup" className={buttonVariants({ variant: "outline", size: "xs" })}>
            {t("dashboard.expiringConnect")}
          </Link>
        </section>
      ) : (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <CardTitle as="h2" className="text-base flex items-center gap-2">
                <Clock className="w-4 h-4 text-status-warning" />
                {t("dashboard.expiringTitle")}
              </CardTitle>
              <Link
                href="/shows?expiring=7"
                className={buttonVariants({ variant: "ghost", size: "sm" })}
              >
                {t("dashboard.expiringOpenLibrary")}
                <ArrowRight className="w-4 h-4" />
              </Link>
            </div>
          </CardHeader>
          <CardContent>
            {expiringItems.length === 0 ? (
              <p className="text-muted-foreground text-center py-3 text-sm">
                {t("dashboard.expiringEmpty")}
              </p>
            ) : (
              <div className="space-y-1.5">
                {expiringItems.map((item) => {
                  const expiry = formatExpiryBadge(item.earliestAvailableUntil, undefined, locale);
                  return (
                    <Link
                      key={item.id}
                      href={item.searchHref}
                      className="flex items-center justify-between gap-3 p-2 hover:bg-muted/50 rounded-lg transition-colors"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <Badge variant="outline" className="text-xs shrink-0">
                          {item.kind === "series"
                            ? t("dashboard.kindSeries")
                            : t("dashboard.kindMovie")}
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
              {t("dashboard.recentTitle")}
            </CardTitle>
            <Link
              href="/downloads?tab=history"
              className={buttonVariants({ variant: "ghost", size: "sm" })}
            >
              {t("dashboard.recentViewAll")}
              <ArrowRight className="w-4 h-4" />
            </Link>
          </div>
        </CardHeader>
        <CardContent>
          {history.length === 0 ? (
            <p className="text-muted-foreground text-center py-3 text-sm">
              {t("dashboard.recentEmpty")}
            </p>
          ) : (
            <div className="space-y-1.5">
              {history.map((item) => (
                <div
                  key={item.nzo_id}
                  className="flex items-center justify-between gap-3 p-2 hover:bg-muted/50 rounded-lg"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    {getStatusBadge(item.status, locale)}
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
