"use client";

import { useEffect, useRef, useState } from "react";
import type { LiveActivityEvent } from "@/lib/live-events";

interface UseLiveEventsOptions {
  enabled?: boolean;
  onQueueUpdated?: () => void;
  onActivityRecorded?: (event: LiveActivityEvent) => void;
}

interface LiveEventsSubscriber {
  onConnectionChange: (connected: boolean) => void;
  onQueueUpdated: () => void;
  onActivityRecorded: (event: LiveActivityEvent) => void;
}

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

/**
 * Tab-scoped ref-counted SSE singleton so multiple mounted components share ONE
 * `/api/events` stream instead of multiplying connections toward the server's 32-client cap,
 * with bounded exponential backoff on disconnects/503s and auth-expiry termination.
 */
class SharedLiveEventsHub {
  private subscribers = new Set<LiveEventsSubscriber>();
  private source: EventSource | null = null;
  private connected = false;
  private backoffMs = INITIAL_BACKOFF_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionProbeInFlight = false;
  private probeController: AbortController | null = null;
  private authHalted = false;
  private generation = 0;

  subscribe(sub: LiveEventsSubscriber): () => void {
    this.subscribers.add(sub);
    sub.onConnectionChange(this.connected);
    if (this.subscribers.size === 1) {
      this.authHalted = false;
      this.backoffMs = INITIAL_BACKOFF_MS;
      this.connect();
    }
    return () => {
      this.subscribers.delete(sub);
      if (this.subscribers.size === 0) {
        this.teardown();
      }
    };
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) return;
    this.connected = next;
    for (const sub of this.subscribers) {
      sub.onConnectionChange(next);
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeSource(): void {
    if (!this.source) return;
    this.source.removeEventListener("open", this.handleOpen);
    this.source.removeEventListener("error", this.handleError);
    this.source.removeEventListener("queue.updated", this.handleQueueUpdated);
    this.source.removeEventListener("activity.recorded", this.handleActivityRecorded);
    this.source.close();
    this.source = null;
  }

  private teardown(): void {
    this.generation += 1;
    this.clearReconnectTimer();
    this.probeController?.abort();
    this.probeController = null;
    this.sessionProbeInFlight = false;
    this.closeSource();
    this.connected = false;
    this.backoffMs = INITIAL_BACKOFF_MS;
    this.authHalted = false;
  }

  private connect(): void {
    if (
      this.subscribers.size === 0 ||
      this.authHalted ||
      this.source !== null ||
      typeof EventSource === "undefined"
    ) {
      return;
    }
    const source = new EventSource("/api/events");
    source.addEventListener("open", this.handleOpen);
    source.addEventListener("error", this.handleError);
    source.addEventListener("queue.updated", this.handleQueueUpdated);
    source.addEventListener("activity.recorded", this.handleActivityRecorded);
    this.source = source;
  }

  private scheduleReconnect(): void {
    if (this.subscribers.size === 0 || this.authHalted || this.reconnectTimer !== null) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private handleOpen = (): void => {
    this.backoffMs = INITIAL_BACKOFF_MS;
    this.setConnected(true);
  };

  private handleError = (): void => {
    this.setConnected(false);
    // Close immediately so the browser does not hammer a 503/max-clients endpoint on its fixed retry timer.
    this.closeSource();
    if (this.subscribers.size === 0 || this.authHalted) return;
    if (typeof fetch === "function" && !this.sessionProbeInFlight) {
      this.sessionProbeInFlight = true;
      void this.probeSessionThenReconnect();
      return;
    }
    this.scheduleReconnect();
  };

  private async probeSessionThenReconnect(): Promise<void> {
    const gen = this.generation;
    this.probeController?.abort();
    const controller = new AbortController();
    this.probeController = controller;
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 5_000);
    let sessionInvalid = false;
    try {
      const res = await fetch("/api/auth/session", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (gen !== this.generation || this.subscribers.size === 0) {
        return;
      }
      if (res.status === 401) {
        sessionInvalid = true;
      } else if (res.ok) {
        const body = (await res.json().catch(() => null)) as {
          enabled?: unknown;
          authenticated?: unknown;
        } | null;
        if (gen !== this.generation || this.subscribers.size === 0) {
          return;
        }
        if (body?.enabled === true && body.authenticated === false) {
          sessionInvalid = true;
          if (typeof window !== "undefined" && window.location.pathname !== "/login") {
            const returnPath = `${window.location.pathname}${window.location.search}`;
            try {
              window.location.assign(`/login?next=${encodeURIComponent(returnPath)}`);
            } catch {
              /* Ignore navigation restrictions in test environments. */
            }
          }
        }
      }
    } catch {
      /* Transient network failures and 5s probe timeouts fall through to bounded exponential backoff. */
    } finally {
      clearTimeout(timeoutId);
      if (gen === this.generation && this.probeController === controller) {
        this.probeController = null;
        this.sessionProbeInFlight = false;
      }
    }

    if (
      gen !== this.generation ||
      (!timedOut && controller.signal.aborted) ||
      this.subscribers.size === 0
    ) {
      return;
    }

    if (sessionInvalid) {
      this.authHalted = true;
      this.clearReconnectTimer();
      this.closeSource();
      return;
    }
    this.scheduleReconnect();
  }

  private handleQueueUpdated = (): void => {
    for (const sub of this.subscribers) {
      sub.onQueueUpdated();
    }
  };

  private handleActivityRecorded = (event: Event): void => {
    const messageEvent = event as MessageEvent<string>;
    try {
      const parsed = JSON.parse(messageEvent.data) as { event?: LiveActivityEvent };
      if (parsed.event && typeof parsed.event.id === "string") {
        for (const sub of this.subscribers) {
          sub.onActivityRecorded(parsed.event);
        }
      }
    } catch {
      /* Ignore malformed SSE payloads and keep stream open. */
    }
  };

  /** Reset internal singleton state between isolated unit tests. */
  resetForTests(): void {
    this.subscribers.clear();
    this.teardown();
  }
}

const sharedHub = new SharedLiveEventsHub();

export function resetLiveEventsHubForTests(): void {
  sharedHub.resetForTests();
}

/**
 * Subscribe to Pingufunk's shared `/api/events` SSE stream while the page is active.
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

    const unsubscribe = sharedHub.subscribe({
      onConnectionChange: (next) => setConnected(next),
      onQueueUpdated: () => queueHandlerRef.current?.(),
      onActivityRecorded: (event) => activityHandlerRef.current?.(event),
    });

    return () => {
      unsubscribe();
      setConnected(false);
    };
  }, [enabled]);

  return connected;
}
