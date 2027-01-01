"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { downloadPollDelay } from "@/lib/download-read";
import { apiFetch } from "@/lib/api-client";
import { parseQueuePage, parseHistoryPage, type DownloadPageMeta } from "@/downloads/download-page";
import { useLiveEvents } from "@/hooks/use-live-events";
import type { UiQueueSlot, UiQueueSummary } from "./queue-controls";
import type { HistorySlot } from "./history-controls";

export const DOWNLOADS_PAGE_SIZE = 50;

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
};
const EMPTY_FILTER = { search: "", category: "", status: "" };

interface DownloadsApiPayload {
  queue?: Partial<UiQueueSummary>;
  history?: unknown;
  historyCounts?: { completed?: number; failed?: number };
  categories?: string[];
  writesEnabled?: boolean;
}

/**
 * Manages queue/history pagination, filtering, abort-safe polling, SSE live
 * updates, and serialised download actions for the desktop Downloads view.
 */
export function useDownloads() {
  const [queue, setQueue] = useState<UiQueueSlot[]>([]);
  const [history, setHistory] = useState<HistorySlot[]>([]);
  const [historyCounts, setHistoryCounts] = useState({ completed: 0, failed: 0 });
  const [categories, setCategories] = useState<string[]>([]);
  const [queueSummary, setQueueSummary] = useState<UiQueueSummary>(DEFAULT_SUMMARY);
  const [writesEnabled, setWritesEnabled] = useState(true);
  const [isLoading, setIsLoading] = useState(true);
  const [lastRefresh, setLastRefresh] = useState<Date>(() => new Date());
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
        if (notice) setActionNotice(notice);
        await fetchData();
      } catch (error) {
        setActionError(
          error instanceof Error && error.message
            ? error.message
            : errorMessage || "Aktion wurde nicht bestätigt. Bestand prüfen."
        );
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
    [fetchData]
  );

  const runSpeedLimitChange = useCallback(
    async (kbps: number, persist?: (value: string) => Promise<void>) => {
      setActionError(null);
      setActionNotice(null);
      setBusyGlobal(true);
      try {
        const value = String(kbps);
        if (persist) {
          await persist(value);
        } else {
          await apiFetch("/api/settings", {
            method: "POST",
            body: { key: "download.speedLimitKbps", value },
          });
        }
        setActionNotice(
          kbps > 0
            ? `Globales Geschwindigkeitslimit auf ${kbps >= 1024 ? `${(kbps / 1024).toFixed(kbps % 1024 === 0 ? 0 : 1)} MB/s` : `${kbps} KB/s`} gesetzt.`
            : "Globales Geschwindigkeitslimit aufgehoben (unbegrenzt)."
        );
        await fetchData();
      } catch (error) {
        setActionError(
          error instanceof Error && error.message
            ? error.message
            : "Geschwindigkeitslimit konnte nicht geändert werden."
        );
      } finally {
        setBusyGlobal(false);
      }
    },
    [fetchData]
  );

  return {
    queue,
    history,
    historyCounts,
    categories,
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
    runSpeedLimitChange,
  };
}
