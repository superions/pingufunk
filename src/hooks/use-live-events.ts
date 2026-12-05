"use client";

import { useEffect, useRef, useState } from "react";
import type { LiveActivityEvent } from "@/lib/live-events";

interface UseLiveEventsOptions {
  enabled?: boolean;
  onQueueUpdated?: () => void;
  onActivityRecorded?: (event: LiveActivityEvent) => void;
}

/**
 * Subscribe to Pingufunk's `/api/events` SSE stream while the page is active.
 * Returns `connected` so callers automatically fall back to throttled polling
 * whenever the EventSource disconnects or the browser does not support SSE.
 */
export function useLiveEvents({
  enabled = true,
  onQueueUpdated,
  onActivityRecorded,
}: UseLiveEventsOptions): boolean {
  const [connected, setConnected] = useState(false);
  const queueHandlerRef = useRef(onQueueUpdated);
  const activityHandlerRef = useRef(onActivityRecorded);

  useEffect(() => {
    queueHandlerRef.current = onQueueUpdated;
  }, [onQueueUpdated]);

  useEffect(() => {
    activityHandlerRef.current = onActivityRecorded;
  }, [onActivityRecorded]);

  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") {
      setConnected(false);
      return;
    }

    const source = new EventSource("/api/events");

    const handleOpen = () => setConnected(true);
    const handleError = () => setConnected(false);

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
      source.removeEventListener("open", handleOpen);
      source.removeEventListener("error", handleError);
      source.removeEventListener("queue.updated", handleQueueUpdated);
      source.removeEventListener("activity.recorded", handleActivityRecorded as EventListener);
      source.close();
      setConnected(false);
    };
  }, [enabled]);

  return connected;
}
