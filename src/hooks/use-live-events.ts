"use client";

import { useEffect, useRef, useState } from "react";
import { useOptionalLiveEventsContext } from "@/contexts/live-events-context";
import type { LiveActivityEvent } from "@/lib/live-events";

interface UseLiveEventsOptions {
  enabled?: boolean;
  onQueueUpdated?: () => void;
  onActivityRecorded?: (event: LiveActivityEvent) => void;
}

/**
 * Subscribe to Pingufunk's `/api/events` SSE stream while the page is active.
 * Automatically reuses the shared tab-wide `LiveEventsProvider` stream when mounted inside
 * `RootLayout` (1 EventSource per tab), with a standalone EventSource fallback for isolated tests.
 */
export function useLiveEvents({
  enabled = true,
  onQueueUpdated,
  onActivityRecorded,
}: UseLiveEventsOptions): boolean {
  const shared = useOptionalLiveEventsContext();
  const [standaloneConnected, setStandaloneConnected] = useState(false);
  const queueHandlerRef = useRef(onQueueUpdated);
  const activityHandlerRef = useRef(onActivityRecorded);

  useEffect(() => {
    queueHandlerRef.current = onQueueUpdated;
  }, [onQueueUpdated]);

  useEffect(() => {
    activityHandlerRef.current = onActivityRecorded;
  }, [onActivityRecorded]);

  // Shared 1-stream subscription when inside LiveEventsProvider.
  useEffect(() => {
    if (!shared || !enabled) return;
    const unsubQueue = shared.subscribeQueue(() => queueHandlerRef.current?.());
    const unsubActivity = shared.subscribeActivity((event) => activityHandlerRef.current?.(event));
    return () => {
      unsubQueue();
      unsubActivity();
    };
  }, [shared, enabled]);

  // Standalone fallback for isolated hook tests rendered outside LiveEventsProvider.
  useEffect(() => {
    if (shared) return;
    if (!enabled || typeof EventSource === "undefined") {
      setStandaloneConnected(false);
      return;
    }

    const source = new EventSource("/api/events");
    let disposed = false;
    let sessionProbeInFlight = false;
    let probeController: AbortController | null = null;

    const probeSessionOnError = async () => {
      probeController?.abort();
      const controller = new AbortController();
      probeController = controller;
      const timeoutId = setTimeout(() => controller.abort(), 5_000);
      try {
        const res = await fetch("/api/auth/session", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (disposed) return;
        if (res.status === 401) {
          source.close();
          return;
        }
        if (!res.ok) return;
        const body = (await res.json().catch(() => null)) as {
          enabled?: unknown;
          authenticated?: unknown;
        } | null;
        if (body?.enabled === true && body.authenticated === false) {
          source.close();
          if (typeof window !== "undefined" && window.location.pathname !== "/login") {
            const returnPath = `${window.location.pathname}${window.location.search}`;
            try {
              window.location.assign(`/login?next=${encodeURIComponent(returnPath)}`);
            } catch {
              /* Ignore navigation restrictions in test environments. */
            }
          }
        }
      } catch {
        /* Transient network failures and unmount aborts are retried by EventSource when active. */
      } finally {
        clearTimeout(timeoutId);
        if (probeController === controller) probeController = null;
        sessionProbeInFlight = false;
      }
    };

    const handleOpen = () => setStandaloneConnected(true);
    const handleError = () => {
      setStandaloneConnected(false);
      if (disposed || sessionProbeInFlight || typeof fetch !== "function") return;
      sessionProbeInFlight = true;
      void probeSessionOnError();
    };

    const handleQueueUpdated = () => {
      queueHandlerRef.current?.();
    };

    const handleActivityRecorded = (event: MessageEvent<string>) => {
      if (!activityHandlerRef.current) return;
      try {
        const parsed = JSON.parse(event.data) as { event?: LiveActivityEvent };
        if (parsed.event && typeof parsed.event.id === "string") {
          activityHandlerRef.current(parsed.event);
        }
      } catch {
        /* Ignore malformed SSE payloads and keep stream open. */
      }
    };

    source.addEventListener("open", handleOpen);
    source.addEventListener("error", handleError);
    source.addEventListener("queue.updated", handleQueueUpdated);
    source.addEventListener("activity.recorded", handleActivityRecorded as EventListener);

    return () => {
      disposed = true;
      probeController?.abort();
      probeController = null;
      source.removeEventListener("open", handleOpen);
      source.removeEventListener("error", handleError);
      source.removeEventListener("queue.updated", handleQueueUpdated);
      source.removeEventListener("activity.recorded", handleActivityRecorded as EventListener);
      source.close();
      setStandaloneConnected(false);
    };
  }, [shared, enabled]);

  if (shared) return enabled && shared.connected;
  return standaloneConnected;
}
