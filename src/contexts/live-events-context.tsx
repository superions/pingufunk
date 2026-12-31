"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import { apiFetch } from "@/lib/api-client";
import { DEFAULT_LOCALE, translate, type Locale } from "@/lib/i18n";
import type { LiveActivityEvent } from "@/lib/live-events";

export type LiveConnectionStatus = "connected" | "connecting" | "limit_reached" | "polling";

export function getLiveStatusLabel(
  status: LiveConnectionStatus,
  locale: Locale = DEFAULT_LOCALE
): string {
  switch (status) {
    case "connected":
      return translate(locale, "sse.connected");
    case "connecting":
      return translate(locale, "sse.connecting");
    case "limit_reached":
      return translate(locale, "sse.limit_reached");
    case "polling":
      return translate(locale, "sse.polling");
  }
}

interface LiveBadgesSummary {
  activeDownloads: number;
  expiringSoon: number;
}

interface LiveEventsContextValue {
  connected: boolean;
  status: LiveConnectionStatus;
  badges: LiveBadgesSummary;
  writesEnabled: boolean;
  subscribeQueue: (handler: () => void) => () => void;
  subscribeActivity: (handler: (event: LiveActivityEvent) => void) => () => void;
}

const LiveEventsContext = createContext<LiveEventsContextValue | null>(null);

const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 1_500;
const BADGE_MIN_REFRESH_MS = 4_000;

/**
 * Owns exactly ONE shared `EventSource("/api/events")` connection per browser tab so Sidebar
 * badges and active pages never open duplicate SSE streams against the 32-client server limit.
 */
export function LiveEventsProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const isLogin = pathname === "/login";
  // Keep initial SSR and client hydration state identical; the effect transitions to "polling" when EventSource is absent.
  const [status, setStatus] = useState<LiveConnectionStatus>("connecting");
  const [badges, setBadges] = useState<LiveBadgesSummary>({ activeDownloads: 0, expiringSoon: 0 });
  const [writesEnabled, setWritesEnabled] = useState(true);

  const queueListeners = useRef(new Set<() => void>());
  const activityListeners = useRef(new Set<(event: LiveActivityEvent) => void>());
  const lastBadgeFetchAt = useRef(0);

  const refreshBadges = useCallback(async (force = false) => {
    const now = Date.now();
    if (!force && now - lastBadgeFetchAt.current < BADGE_MIN_REFRESH_MS) return;
    lastBadgeFetchAt.current = now;
    try {
      const [dl, shows] = await Promise.all([
        apiFetch<{ queue?: { slots?: unknown[] } }>("/api/downloads?limit=5", {
          timeoutMs: 6_000,
        }).catch(() => null),
        apiFetch<{ summary?: { expiringSoonCount?: number } }>("/api/shows", {
          timeoutMs: 8_000,
        }).catch(() => null),
      ]);
      setBadges((prev) => ({
        activeDownloads: Array.isArray(dl?.queue?.slots)
          ? dl.queue.slots.length
          : prev.activeDownloads,
        expiringSoon:
          typeof shows?.summary?.expiringSoonCount === "number"
            ? shows.summary.expiringSoonCount
            : prev.expiringSoon,
      }));
    } catch {
      /* Badge counters are strictly non-blocking UI hints. */
    }
  }, []);

  useEffect(() => {
    if (isLogin) return;
    void refreshBadges(true);
  }, [isLogin, refreshBadges]);

  // Probe server readiness once per navigation so MaintenanceBanner & write controls share one source of truth.
  useEffect(() => {
    if (isLogin || typeof fetch !== "function") {
      setWritesEnabled(true);
      return;
    }
    const controller = new AbortController();
    void fetch("/api/health?mode=ready", { cache: "no-store", signal: controller.signal })
      .then((res) => res.json().catch(() => null))
      .then((body: { writesEnabled?: unknown } | null) => {
        if (!controller.signal.aborted && body && typeof body.writesEnabled === "boolean") {
          setWritesEnabled(body.writesEnabled);
        }
      })
      .catch(() => {
        /* Ignore transient health-probe failures; write APIs remain enforced server-side. */
      });
    return () => controller.abort();
  }, [isLogin, pathname]);

  useEffect(() => {
    if (isLogin) {
      setStatus("polling");
      return;
    }
    if (typeof EventSource === "undefined") {
      setStatus("polling");
      return;
    }

    let disposed = false;
    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let probeController: AbortController | null = null;
    let retryAttempt = 0;

    const cleanupSource = () => {
      if (!source) return;
      source.close();
      source = null;
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer) return;
      const delay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.min(retryAttempt, 5));
      retryAttempt++;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!disposed) connect();
      }, delay);
    };

    const diagnoseFailure = async () => {
      if (disposed || typeof fetch !== "function") {
        setStatus("polling");
        scheduleReconnect();
        return;
      }
      probeController?.abort();
      const controller = new AbortController();
      probeController = controller;
      const timeoutId = setTimeout(() => controller.abort(), 5_000);
      try {
        const sessionRes = await fetch("/api/auth/session", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (disposed) return;
        if (sessionRes.status === 401) {
          cleanupSource();
          setStatus("polling");
          return;
        }
        if (sessionRes.ok) {
          const body = (await sessionRes.json().catch(() => null)) as {
            enabled?: unknown;
            authenticated?: unknown;
          } | null;
          if (body?.enabled === true && body.authenticated === false) {
            cleanupSource();
            setStatus("polling");
            if (typeof window !== "undefined" && window.location.pathname !== "/login") {
              const returnPath = `${window.location.pathname}${window.location.search}`;
              try {
                window.location.assign(`/login?next=${encodeURIComponent(returnPath)}`);
              } catch {
                /* Ignore navigation restrictions in test environments. */
              }
            }
            return;
          }
        }

        // Check whether the SSE hub is saturated (HTTP 503) so UI shows an explicit state & backs off.
        const probeEvents = await fetch("/api/events", {
          cache: "no-store",
          headers: { Accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (disposed) {
          void probeEvents.body?.cancel().catch(() => {});
          return;
        }
        const probeStatus = probeEvents.status;
        void probeEvents.body?.cancel().catch(() => {});
        setStatus(probeStatus === 503 ? "limit_reached" : "polling");
      } catch {
        if (!disposed) setStatus("polling");
      } finally {
        clearTimeout(timeoutId);
        if (probeController === controller) probeController = null;
        if (!disposed) scheduleReconnect();
      }
    };

    const connect = () => {
      if (disposed) return;
      cleanupSource();
      setStatus((prev) => (prev === "limit_reached" ? "limit_reached" : "connecting"));
      const next = new EventSource("/api/events");
      source = next;

      next.addEventListener("open", () => {
        if (disposed || source !== next) return;
        retryAttempt = 0;
        setStatus("connected");
      });

      next.addEventListener("error", () => {
        if (disposed || source !== next) return;
        // Close immediately and reconnect with controlled exponential backoff instead of 1s browser spam.
        cleanupSource();
        void diagnoseFailure();
      });

      next.addEventListener("queue.updated", () => {
        if (disposed) return;
        for (const fn of queueListeners.current) fn();
        void refreshBadges(false);
      });

      next.addEventListener("activity.recorded", ((event: MessageEvent<string>) => {
        if (disposed) return;
        try {
          const parsed = JSON.parse(event.data) as { event?: LiveActivityEvent };
          if (parsed.event && typeof parsed.event.id === "string") {
            for (const fn of activityListeners.current) fn(parsed.event);
          }
        } catch {
          /* Ignore malformed SSE payloads and keep stream open. */
        }
      }) as EventListener);
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      probeController?.abort();
      probeController = null;
      cleanupSource();
      setStatus("polling");
    };
  }, [isLogin, refreshBadges]);

  const subscribeQueue = useCallback((handler: () => void) => {
    queueListeners.current.add(handler);
    return () => {
      queueListeners.current.delete(handler);
    };
  }, []);

  const subscribeActivity = useCallback((handler: (event: LiveActivityEvent) => void) => {
    activityListeners.current.add(handler);
    return () => {
      activityListeners.current.delete(handler);
    };
  }, []);

  const value = useMemo<LiveEventsContextValue>(
    () => ({
      connected: status === "connected",
      status,
      badges,
      writesEnabled,
      subscribeQueue,
      subscribeActivity,
    }),
    [status, badges, writesEnabled, subscribeQueue, subscribeActivity]
  );

  return <LiveEventsContext.Provider value={value}>{children}</LiveEventsContext.Provider>;
}

export function useOptionalLiveEventsContext(): LiveEventsContextValue | null {
  return useContext(LiveEventsContext);
}

/** Authoritative read-only maintenance state from the shared readiness probe (defaults to `true` outside provider). */
export function useWritesEnabled(): boolean {
  const ctx = useContext(LiveEventsContext);
  return ctx ? ctx.writesEnabled : true;
}

const FALLBACK_STATUS: {
  connected: boolean;
  status: LiveConnectionStatus;
  badges: LiveBadgesSummary;
} = {
  connected: false,
  status: "polling",
  badges: { activeDownloads: 0, expiringSoon: 0 },
};

/** Read shared SSE connection status and live sidebar counts without opening a second stream. */
export function useLiveEventsStatus() {
  const ctx = useContext(LiveEventsContext);
  if (!ctx) return FALLBACK_STATUS;
  return { connected: ctx.connected, status: ctx.status, badges: ctx.badges };
}
