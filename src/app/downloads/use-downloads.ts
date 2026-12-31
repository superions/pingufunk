"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { downloadPollDelay } from "@/lib/download-read";
import { apiFetch } from "@/lib/api-client";
import { parseQueuePage, parseHistoryPage, type DownloadPageMeta } from "@/downloads/download-page";
import { useLiveEvents } from "@/hooks/use-live-events";
import { useToast } from "@/components/shared/toast-provider";
import type { UiQueueSlot } from "./queue-controls";
import type { UiQueueSummary } from "./queue-status-header";
import type { HistorySlot } from "./history-controls";
import type { TransportLanesStatus } from "./lane-status-strip";

export const DOWNLOADS_PAGE_SIZE = 50;

export type DownloadsTab = "queue" | "history";

const EMPTY_META: DownloadPageMeta = {
  noofslots: 0,
  noofslots_total: 0,
  start: 0,
  limit: DOWNLOADS_PAGE_SIZE,
};
const DEFAULT_SUMMARY: UiQueueSummary = {
  status: "Idle",
  paused: false,
  speed: "0 B/s",
  mb: "0.00",
  mbleft: "0.00",
  diskspace1: "0.00",
  diskspacetotal1: "0.00",
  diskspace2: "0.00",
  diskspacetotal2: "0.00",
};
const DEFAULT_LANES: TransportLanesStatus = {
  mp4: { active: 0, limit: 4 },
  hls: { active: 0, limit: 1 },
  youtube: { active: 0, limit: 1 },
};
const EMPTY_FILTER = { search: "", category: "", status: "" };

interface DownloadsApiPayload {
  queue?: Partial<UiQueueSummary> & { speedlimit?: string };
  history?: unknown;
  historyCounts?: { completed?: number; failed?: number };
  categories?: string[];
  lanes?: Partial<TransportLanesStatus>;
  speedlimit?: string;
  writesEnabled?: boolean;
}

/**
 * Manages queue/history pagination, URL-synced tabs, lane/speedlimit telemetry,
 * filtering, abort-safe polling, SSE live updates, and serialised download actions.
 */
export function useDownloads() {
  const { pushToast } = useToast();
  const [activeTab, setActiveTabState] = useState<DownloadsTab>("queue");
  const [queue, setQueue] = useState<UiQueueSlot[]>([]);
  const [history, setHistory] = useState<HistorySlot[]>([]);
  const [historyCounts, setHistoryCounts] = useState({ completed: 0, failed: 0 });
  const [categories, setCategories] = useState<string[]>([]);
  const [lanes, setLanes] = useState<TransportLanesStatus>(DEFAULT_LANES);
  const [speedlimit, setSpeedlimit] = useState("0");
  const [queueSummary, setQueueSummary] = useState<UiQueueSummary>(DEFAULT_SUMMARY);
  const [writesEnabled, setWritesEnabled] = useState(true);
  const [isLoading, setIsLoading] = useState(true);
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set());
  const [busyGlobal, setBusyGlobal] = useState(false);
  const [starts, setStarts] = useState({ queue: 0, history: 0 });
  const [queueMeta, setQueueMeta] = useState(EMPTY_META);
  const [historyMeta, setHistoryMeta] = useState(EMPTY_META);
  const [filter, setFilter] = useState(EMPTY_FILTER);
  const [draft, setDraft] = useState(EMPTY_FILTER);
  const [visible, setVisible] = useState(true);
  const [loadedKey, setLoadedKey] = useState("");
  const generation = useRef(0);
  const pendingRead = useRef<AbortController | null>(null);
  const dataKey = useRef("");
  const requestKey = `${starts.queue}/${starts.history}/${JSON.stringify(filter)}`;

  // Hydrate `?tab=queue|history` client-side after mount to keep SSR/client HTML identical.
  useEffect(() => {
    try {
      const param = new URLSearchParams(window.location.search).get("tab");
      if (param === "history" || param === "queue") {
        setActiveTabState(param);
      }
    } catch {
      /* Ignore URL restrictions in synthetic test environments. */
    }
  }, []);

  const setActiveTab = useCallback((next: DownloadsTab) => {
    setActiveTabState(next);
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("tab", next);
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    } catch {
      /* Ignore history restrictions in test environments. */
    }
  }, []);

  const fetchData = useCallback(async () => {
    const current = ++generation.current;
    pendingRead.current?.abort();
    const controller = new AbortController();
    pendingRead.current = controller;
    setIsLoading(true);
    if (dataKey.current !== requestKey) {
      // Keep stale data only for the same page/filter; never mislabel a new window after failure.
      setQueue([]);
      setHistory([]);
      setQueueMeta({ ...EMPTY_META, start: starts.queue });
      setHistoryMeta({ ...EMPTY_META, start: starts.history });
    }
    try {
      const params = new URLSearchParams({
        queueStart: String(starts.queue),
        queueLimit: String(DOWNLOADS_PAGE_SIZE),
        historyStart: String(starts.history),
        historyLimit: String(DOWNLOADS_PAGE_SIZE),
      });
      if (filter.search) params.set("search", filter.search);
      if (filter.category) params.set("category", filter.category);
      if (filter.status) params.set("status", filter.status);

      const data = await apiFetch<DownloadsApiPayload>(`/api/downloads?${params}`, {
        signal: controller.signal,
        timeoutMs: 15_000,
      });
      const nextQueue = parseQueuePage(data?.queue, starts.queue, DOWNLOADS_PAGE_SIZE);
      const nextHistory = parseHistoryPage(data?.history, starts.history, DOWNLOADS_PAGE_SIZE);
      if (current !== generation.current) return;
      setQueue(nextQueue.slots);
      setQueueMeta(nextQueue.meta);
      setHistory(nextHistory.slots);
      setHistoryMeta(nextHistory.meta);
      setHistoryCounts({
        completed:
          typeof data.historyCounts?.completed === "number"
            ? data.historyCounts.completed
            : nextHistory.slots.filter((slot) => slot.status.toLowerCase() === "completed").length,
        failed:
          typeof data.historyCounts?.failed === "number"
            ? data.historyCounts.failed
            : nextHistory.slots.filter((slot) => slot.status.toLowerCase() === "failed").length,
      });
      setCategories(Array.isArray(data.categories) ? data.categories : []);
      if (data.lanes) {
        setLanes({
          mp4: data.lanes.mp4 ?? DEFAULT_LANES.mp4,
          hls: data.lanes.hls ?? DEFAULT_LANES.hls,
          youtube: data.lanes.youtube ?? DEFAULT_LANES.youtube,
        });
      }
      setSpeedlimit(
        typeof data.speedlimit === "string"
          ? data.speedlimit
          : typeof data.queue?.speedlimit === "string"
            ? data.queue.speedlimit
            : "0"
      );
      setWritesEnabled(data.writesEnabled !== false);
      setQueueSummary({
        ...DEFAULT_SUMMARY,
        ...data.queue,
        paused: Boolean(data.queue?.paused),
      });
      dataKey.current = requestKey;
      setLoadedKey(requestKey);
      setReadError(null);
      setLastRefresh(new Date());
    } catch {
      if (current === generation.current && !controller.signal.aborted) {
        setReadError(
          "Downloads konnten nicht aktualisiert werden. Ein angezeigter Bestand kann veraltet sein."
        );
      }
    } finally {
      if (current === generation.current) {
        pendingRead.current = null;
        setIsLoading(false);
      }
    }
  }, [starts.queue, starts.history, filter, requestKey]);

  const cancelRead = useCallback(() => {
    generation.current++;
    pendingRead.current?.abort();
  }, []);

  useEffect(() => {
    void fetchData();
    return cancelRead;
  }, [fetchData, cancelRead]);

  useEffect(() => {
    const update = () => {
      const next = document.visibilityState === "visible";
      setVisible(next);
      if (next) void fetchData();
    };
    setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, [fetchData]);

  const sseConnected = useLiveEvents({ enabled: visible, onQueueUpdated: () => void fetchData() });

  useEffect(() => {
    // When SSE is active and reads are healthy, fall back to a light 30s safety refresh only.
    const delay =
      sseConnected && !readError
        ? visible
          ? 30_000
          : null
        : downloadPollDelay(visible, queueMeta.noofslots_total, readError !== null);
    if (delay === null || isLoading) return;
    const timer = setTimeout(() => void fetchData(), delay);
    return () => clearTimeout(timer);
  }, [
    visible,
    sseConnected,
    queueMeta.noofslots_total,
    readError,
    isLoading,
    lastRefresh,
    fetchData,
  ]);

  const runAction = useCallback(
    async (
      body: Record<string, unknown>,
      lockId?: string,
      errorMessage?: string,
      onSuccess?: (data: Record<string, unknown>) => string | null
    ) => {
      setActionError(null);
      setActionNotice(null);
      if (lockId) setPendingIds((prev) => new Set(prev).add(lockId));
      else setBusyGlobal(true);
      try {
        const data = await apiFetch<Record<string, unknown>>("/api/downloads", {
          method: "POST",
          body,
        });
        if (!data?.status) {
          throw new Error(
            (typeof data?.error === "string" && data.error) ||
              errorMessage ||
              "Aktion fehlgeschlagen"
          );
        }
        const notice = onSuccess?.(data) ?? null;
        if (notice) {
          setActionNotice(notice);
          pushToast({ title: notice, variant: "success" });
        }
        await fetchData();
      } catch (error) {
        const msg =
          error instanceof Error && error.message
            ? error.message
            : errorMessage || "Aktion wurde nicht bestätigt. Bestand prüfen.";
        setActionError(msg);
        pushToast({ title: msg, variant: "error" });
      } finally {
        if (lockId) {
          setPendingIds((prev) => {
            const next = new Set(prev);
            next.delete(lockId);
            return next;
          });
        } else {
          setBusyGlobal(false);
        }
      }
    },
    [fetchData, pushToast]
  );

  return {
    activeTab,
    setActiveTab,
    queue,
    history,
    historyCounts,
    categories,
    lanes,
    speedlimit,
    queueSummary,
    writesEnabled,
    isLoading,
    lastRefresh,
    readError,
    actionError,
    actionNotice,
    pendingIds,
    busyGlobal,
    queueMeta,
    historyMeta,
    filter,
    draft,
    setDraft,
    applyFilter: () => {
      setStarts({ queue: 0, history: 0 });
      setFilter(draft);
    },
    resetFilter: () => {
      setDraft(EMPTY_FILTER);
      setFilter(EMPTY_FILTER);
      setStarts({ queue: 0, history: 0 });
    },
    setQueueStart: (start: number) => setStarts((prev) => ({ ...prev, queue: start })),
    setHistoryStart: (start: number) => setStarts((prev) => ({ ...prev, history: start })),
    requestKey,
    loadedKey,
    sseConnected,
    fetchData,
    runAction,
  };
}
