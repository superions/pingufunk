export const MAX_LIVE_EVENT_SUBSCRIBERS = 32;
export const DEFAULT_QUEUE_THROTTLE_MS = 1000;

export interface LiveActivityEvent {
  id: string;
  timestamp: string;
  category: "search" | "download" | "sync" | "error";
  type: string;
  target: string;
  durationMs?: number;
  resultCount?: number;
  enrichmentStatus?: string;
  outcome: "ok" | "partial" | "error";
  errorCode?: string;
  detail?: string;
  releaseSample?: string[];
}

export type LiveEvent =
  | {
      type: "queue.updated";
      timestamp: string;
      reason?: string;
    }
  | {
      type: "activity.recorded";
      timestamp: string;
      event: LiveActivityEvent;
    };

export type LiveEventListener = (event: LiveEvent) => void;

interface LiveEventHubState {
  subscribers: Set<LiveEventListener>;
  lastQueueEmitAt: number;
  pendingQueueTimer: ReturnType<typeof setTimeout> | null;
  pendingQueueReason: string | undefined;
  queueThrottleMs: number;
}

const globalState = globalThis as typeof globalThis & {
  __pingufunkLiveEvents?: LiveEventHubState;
};

function getHub(): LiveEventHubState {
  if (!globalState.__pingufunkLiveEvents) {
    globalState.__pingufunkLiveEvents = {
      subscribers: new Set(),
      lastQueueEmitAt: 0,
      pendingQueueTimer: null,
      pendingQueueReason: undefined,
      queueThrottleMs: DEFAULT_QUEUE_THROTTLE_MS,
    };
  }
  return globalState.__pingufunkLiveEvents;
}

function cloneLiveEvent(event: LiveEvent): LiveEvent {
  if (event.type !== "activity.recorded") return { ...event };
  return {
    ...event,
    event: {
      ...event.event,
      ...(event.event.releaseSample ? { releaseSample: [...event.event.releaseSample] } : {}),
    },
  };
}

function broadcast(event: LiveEvent): void {
  const hub = getHub();
  if (hub.subscribers.size === 0) return;
  for (const listener of Array.from(hub.subscribers)) {
    try {
      listener(cloneLiveEvent(event));
    } catch {
      /* Individual subscriber failure must not break other active SSE streams. */
    }
  }
}

/**
 * Subscribe to the in-process live event hub.
 * Returns `null` when `MAX_LIVE_EVENT_SUBSCRIBERS` is already reached so callers
 * can fail closed with HTTP 503 instead of growing listeners without bound.
 */
export function subscribeLiveEvents(listener: LiveEventListener): (() => void) | null {
  const hub = getHub();
  if (hub.subscribers.size >= MAX_LIVE_EVENT_SUBSCRIBERS) {
    return null;
  }
  hub.subscribers.add(listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    hub.subscribers.delete(listener);
    if (hub.subscribers.size === 0 && hub.pendingQueueTimer !== null) {
      clearTimeout(hub.pendingQueueTimer);
      hub.pendingQueueTimer = null;
      hub.pendingQueueReason = undefined;
    }
  };
}

/**
 * Notify active SSE clients that queue/history state changed.
 * Throttled to at most one emission per `queueThrottleMs` (default 1s) with one
 * trailing edge flush so rapid progress ticks never flood clients or DB polls.
 */
export function emitQueueUpdated(reason?: string): void {
  const hub = getHub();
  if (hub.subscribers.size === 0) return;

  const now = Date.now();
  const elapsed = now - hub.lastQueueEmitAt;
  if (elapsed >= hub.queueThrottleMs) {
    if (hub.pendingQueueTimer !== null) {
      clearTimeout(hub.pendingQueueTimer);
      hub.pendingQueueTimer = null;
      hub.pendingQueueReason = undefined;
    }
    hub.lastQueueEmitAt = now;
    broadcast({
      type: "queue.updated",
      timestamp: new Date(now).toISOString(),
      ...(reason ? { reason } : {}),
    });
    return;
  }

  hub.pendingQueueReason = reason ?? hub.pendingQueueReason;
  if (hub.pendingQueueTimer === null) {
    const remaining = Math.max(1, hub.queueThrottleMs - elapsed);
    hub.pendingQueueTimer = setTimeout(() => {
      const nextReason = hub.pendingQueueReason;
      hub.pendingQueueTimer = null;
      hub.pendingQueueReason = undefined;
      if (hub.subscribers.size === 0) return;
      hub.lastQueueEmitAt = Date.now();
      broadcast({
        type: "queue.updated",
        timestamp: new Date(hub.lastQueueEmitAt).toISOString(),
        ...(nextReason ? { reason: nextReason } : {}),
      });
    }, remaining);
    hub.pendingQueueTimer.unref?.();
  }
}

/** Broadcast one newly recorded redacted activity event to connected SSE clients. */
export function emitActivityRecorded(event: LiveActivityEvent): void {
  const hub = getHub();
  if (hub.subscribers.size === 0) return;
  broadcast({
    type: "activity.recorded",
    timestamp: event.timestamp,
    event: {
      ...event,
      ...(event.releaseSample ? { releaseSample: [...event.releaseSample] } : {}),
    },
  });
}

export function getLiveEventSubscriberCount(): number {
  return getHub().subscribers.size;
}

export function setQueueThrottleMsForTests(ms: number): void {
  getHub().queueThrottleMs = Math.max(0, ms);
}

export function resetLiveEventsForTests(): void {
  const hub = getHub();
  if (hub.pendingQueueTimer !== null) {
    clearTimeout(hub.pendingQueueTimer);
    hub.pendingQueueTimer = null;
  }
  hub.pendingQueueReason = undefined;
  hub.lastQueueEmitAt = 0;
  hub.queueThrottleMs = DEFAULT_QUEUE_THROTTLE_MS;
  hub.subscribers.clear();
}

export const DEFAULT_SSE_HEARTBEAT_MS = 20_000;

/**
 * Create a bounded Server-Sent Events `Response` backed by the in-process hub.
 * Returns `null` when `MAX_LIVE_EVENT_SUBSCRIBERS` is reached so the route can
 * answer HTTP 503 cleanly without leaking listeners or heartbeat timers.
 */
export function createLiveEventsResponse(
  signal?: AbortSignal,
  options?: { heartbeatMs?: number }
): Response | null {
  const heartbeatMs = Math.max(10, options?.heartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS);
  const encoder = new TextEncoder();

  let unsubscribe: (() => void) | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (unsubscribe) {
      const fn = unsubscribe;
      unsubscribe = null;
      fn();
    }
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
  };

  const safeEnqueue = (chunk: string) => {
    if (closed || !streamController) return;
    try {
      streamController.enqueue(encoder.encode(chunk));
    } catch {
      cleanup();
    }
  };

  const onAbort = () => {
    const controller = streamController;
    cleanup();
    try {
      controller?.close();
    } catch {
      /* Stream may already be closed or cancelled. */
    }
  };

  unsubscribe = subscribeLiveEvents((event) => {
    safeEnqueue(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  });
  if (!unsubscribe) {
    return null;
  }

  if (signal?.aborted) {
    cleanup();
    return new Response("", {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
      },
    });
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      safeEnqueue(": connected\n\n");
      heartbeatTimer = setInterval(() => {
        safeEnqueue(": heartbeat\n\n");
      }, heartbeatMs);
      heartbeatTimer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
