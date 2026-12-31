"use client";

import { useState } from "react";
import { Download, Pause, Play, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { EmptyState } from "@/components/shared/empty-state";
import { ProgressBar } from "@/components/shared/progress-bar";
import { CardSkeleton } from "@/components/shared/skeletons";
import { getStatusBadge } from "@/components/shared/status-badge";
import { useLocale } from "@/contexts/locale-context";
import { translate, type Locale } from "@/lib/i18n";

export interface DashboardQueueSlot {
  nzo_id: string;
  filename: string;
  status: string;
  percentage: string;
  timeleft: string;
  mb: string;
  mbleft: string;
  speed: string;
}

function formatActiveTransferSubtitle(item: DashboardQueueSlot, locale: Locale): string {
  const lower = item.status.toLowerCase();
  if (lower === "paused") return translate(locale, "dashboard.transferPaused");
  if (lower === "queued") return translate(locale, "dashboard.transferQueued");
  if (lower === "converting" || lower === "extracting") {
    return translate(locale, "dashboard.transferMuxing");
  }
  const parts: string[] = [];
  if (item.speed && item.speed !== "0 B/s") parts.push(item.speed);
  if (item.timeleft && item.timeleft !== "0:00:00") {
    parts.push(translate(locale, "dashboard.transferRemaining", { time: item.timeleft }));
  }
  return parts.length > 0 ? parts.join(" · ") : translate(locale, "dashboard.transferRunning");
}

function formatActiveSize(mbRaw: string): string {
  const mb = Number.parseFloat(mbRaw);
  return Number.isFinite(mb) && mb > 0 ? `${mbRaw} MB` : "—";
}

interface ActiveDownloadsCardProps {
  queue: DashboardQueueSlot[];
  isLoading: boolean;
  loadError: string | null;
  writesEnabled: boolean;
  pendingActionId: string | null;
  onRefresh: () => void;
  onQuickAction: (id: string, body: Record<string, unknown>, successMsg: string) => void;
}

/** Dashboard active-download list with visual progress bar and Pause/Resume/Cancel quick actions. */
export function ActiveDownloadsCard({
  queue,
  isLoading,
  loadError,
  writesEnabled,
  pendingActionId,
  onRefresh,
  onQuickAction,
}: ActiveDownloadsCardProps) {
  const { locale, t } = useLocale();
  const [cancelTarget, setCancelTarget] = useState<DashboardQueueSlot | null>(null);

  return (
    <>
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <CardTitle as="h2" className="text-base">
              {t("dashboard.activeTitle")}
            </CardTitle>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t("dashboard.activeRefreshAria")}
              onClick={onRefresh}
            >
              <RefreshCw className="w-4 h-4" />
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {loadError && (
            <p role="alert" className="text-sm text-status-error mb-3">
              {loadError}
            </p>
          )}
          {isLoading ? (
            <CardSkeleton count={2} />
          ) : queue.length === 0 ? (
            <EmptyState
              icon={<Download className="h-5 w-5" />}
              title={t("dashboard.activeEmptyTitle")}
              description={t("dashboard.activeEmptyDesc")}
            />
          ) : (
            <div className="space-y-3">
              {queue.map((item) => {
                const lower = item.status.toLowerCase();
                const isPaused = lower === "paused";
                const isConverting = lower === "converting" || lower === "extracting";
                const canPause = lower === "queued" || lower === "downloading";
                const pct = Math.max(0, Math.min(100, Number.parseFloat(item.percentage) || 0));
                const busy = !writesEnabled || pendingActionId === item.nzo_id;

                return (
                  <div key={item.nzo_id} className="space-y-2 rounded-lg border bg-muted/35 p-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-sm truncate" title={item.filename}>
                          {item.filename}
                        </p>
                        <div className="flex flex-wrap items-center gap-2 mt-1">
                          {getStatusBadge(item.status, locale)}
                          <span className="text-xs text-muted-foreground tabular-nums">
                            {formatActiveTransferSubtitle(item, locale)}
                          </span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <div className="text-right tabular-nums">
                          <p className="text-sm font-semibold">{pct}%</p>
                          <p className="text-xs text-muted-foreground">
                            {formatActiveSize(item.mb)}
                          </p>
                        </div>
                        <div className="flex items-center gap-0.5">
                          {isPaused ? (
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              disabled={busy}
                              aria-label={`${t("dashboard.actionResume")}: ${item.filename}`}
                              title={t("dashboard.actionResume")}
                              onClick={() =>
                                onQuickAction(
                                  item.nzo_id,
                                  { action: "resume", ids: [item.nzo_id] },
                                  t("dashboard.toastResumed")
                                )
                              }
                            >
                              <Play className="w-3.5 h-3.5" />
                            </Button>
                          ) : (
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              disabled={busy || !canPause}
                              aria-label={`${t("dashboard.actionPause")}: ${item.filename}`}
                              title={t("dashboard.actionPause")}
                              onClick={() =>
                                onQuickAction(
                                  item.nzo_id,
                                  { action: "pause", ids: [item.nzo_id] },
                                  t("dashboard.toastPaused")
                                )
                              }
                            >
                              <Pause className="w-3.5 h-3.5" />
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            disabled={busy}
                            aria-label={`${t("common.cancel")}: ${item.filename}`}
                            title={t("dashboard.actionCancel")}
                            onClick={() => setCancelTarget(item)}
                          >
                            <Trash2 className="w-3.5 h-3.5 text-status-error" />
                          </Button>
                        </div>
                      </div>
                    </div>
                    <ProgressBar
                      value={pct}
                      indeterminate={isConverting && pct === 0}
                      variant={isPaused ? "warning" : isConverting ? "info" : "default"}
                      ariaLabel={`${item.filename} (${pct}%)`}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={cancelTarget !== null}
        onOpenChange={(open) => {
          if (!open) setCancelTarget(null);
        }}
        title={t("dashboard.cancelDialogTitle")}
        description={t("dashboard.cancelDialogDesc", { name: cancelTarget?.filename ?? "" })}
        confirmLabel={t("dashboard.cancelDialogConfirm")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={() => {
          if (!cancelTarget) return;
          const target = cancelTarget;
          setCancelTarget(null);
          onQuickAction(
            target.nzo_id,
            { action: "delete", target: "queue", ids: [target.nzo_id], delFiles: true },
            t("dashboard.toastCancelled")
          );
        }}
      />
    </>
  );
}
