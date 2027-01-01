import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { resetLiveEventsHubForTests, useLiveEvents } from "./use-live-events";

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  closed = false;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener): void {
    const set = this.listeners.get(type) ?? new Set<EventListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: Event = new Event(type)): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  close(): void {
    this.closed = true;
  }
}

describe("useLiveEvents shared tab singleton, session probe & exponential backoff", () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    resetLiveEventsHubForTests();
    vi.stubGlobal("EventSource", MockEventSource);
  });

  afterEach(() => {
    cleanup();
    resetLiveEventsHubForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("aborts an in-flight /api/auth/session probe and closes EventSource on unmount", () => {
    let observedSignal: AbortSignal | null | undefined;
    const fetchSpy = vi.fn<typeof globalThis.fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          observedSignal = init?.signal;
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true }
          );
        })
    );
    vi.stubGlobal("fetch", fetchSpy);

    const { unmount } = renderHook(() => useLiveEvents({ enabled: true }));
    expect(MockEventSource.instances).toHaveLength(1);
    const source = MockEventSource.instances[0]!;

    act(() => {
      source.emit("error");
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/auth/session",
      expect.objectContaining({
        cache: "no-store",
        signal: expect.any(AbortSignal),
      })
    );
    expect(observedSignal?.aborted).toBe(false);

    unmount();

    expect(source.closed).toBe(true);
    expect(observedSignal?.aborted).toBe(true);
  });

  it("shares a single EventSource across concurrent subscribers and closes only when the last unmounts", () => {
    const queueA = vi.fn();
    const queueB = vi.fn();
    const activityB = vi.fn();

    const hookA = renderHook(() => useLiveEvents({ onQueueUpdated: queueA }));
    const hookB = renderHook(() =>
      useLiveEvents({ onQueueUpdated: queueB, onActivityRecorded: activityB })
    );

    expect(MockEventSource.instances).toHaveLength(1);
    const source = MockEventSource.instances[0]!;
    expect(source.url).toBe("/api/events");

    act(() => {
      source.emit("open");
    });
    expect(hookA.result.current).toBe(true);
    expect(hookB.result.current).toBe(true);

    act(() => {
      source.emit("queue.updated");
      source.emit(
        "activity.recorded",
        new MessageEvent("activity.recorded", {
          data: JSON.stringify({
            event: {
              id: "evt-1",
              timestamp: "2027-01-01T12:00:00Z",
              category: "download",
              type: "ui.enqueue",
              target: "Tatort",
              outcome: "ok",
            },
          }),
        })
      );
    });
    expect(queueA).toHaveBeenCalledTimes(1);
    expect(queueB).toHaveBeenCalledTimes(1);
    expect(activityB).toHaveBeenCalledTimes(1);

    // Unmounting A keeps the shared stream alive for B.
    hookA.unmount();
    expect(source.closed).toBe(false);

    // Unmounting B drops subscriber count to 0 and closes the EventSource.
    hookB.unmount();
    expect(source.closed).toBe(true);
  });

  it("applies exponential backoff on consecutive disconnects and halts permanently on expired session", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ enabled: false, authenticated: true }), { status: 200 })
      )
    );

    const hook = renderHook(() => useLiveEvents({}));
    expect(MockEventSource.instances).toHaveLength(1);

    // First error -> closes broken source, probes session, schedules 1000ms reconnect
    await act(async () => {
      MockEventSource.instances[0]!.emit("error");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(MockEventSource.instances[0]!.closed).toBe(true);
    expect(hook.result.current).toBe(false);

    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(MockEventSource.instances).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(MockEventSource.instances).toHaveLength(2);

    // Second consecutive error -> backs off to 2000ms
    await act(async () => {
      MockEventSource.instances[1]!.emit("error");
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(MockEventSource.instances).toHaveLength(2);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(MockEventSource.instances).toHaveLength(3);

    // Unauthenticated session probe halts reconnects permanently
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ enabled: true, authenticated: false }), { status: 200 })
      )
    );

    await act(async () => {
      MockEventSource.instances[2]!.emit("error");
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(MockEventSource.instances).toHaveLength(3);
  });

  it("ignores stale aborted session probe settling after teardown and immediate resubscribe (P1.1)", async () => {
    vi.useFakeTimers();
    let rejectFirstProbe!: (err: unknown) => void;
    const fetchSpy = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((_resolve, reject) => {
            rejectFirstProbe = reject;
          })
      )
      .mockResolvedValue(
        new Response(JSON.stringify({ enabled: false, authenticated: true }), { status: 200 })
      );
    vi.stubGlobal("fetch", fetchSpy);

    // Subscriber A mounts and triggers an error -> starts probe #1
    const hookA = renderHook(() => useLiveEvents({ enabled: true }));
    expect(MockEventSource.instances).toHaveLength(1);
    act(() => {
      MockEventSource.instances[0]!.emit("error");
    });

    // Subscriber A unmounts (teardown bumps generation) and Subscriber B mounts immediately
    hookA.unmount();
    const hookB = renderHook(() => useLiveEvents({ enabled: true }));
    expect(MockEventSource.instances).toHaveLength(2);

    // Stale probe #1 rejects asynchronously AFTER Subscriber B mounted -> must NOT arm a timer or touch backoff
    await act(async () => {
      rejectFirstProbe(new DOMException("Aborted", "AbortError"));
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(MockEventSource.instances).toHaveLength(2);

    // If Subscriber B's stream later errors, it must start fresh at 1000ms backoff (not doubled to 2000ms)
    await act(async () => {
      MockEventSource.instances[1]!.emit("error");
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(MockEventSource.instances).toHaveLength(3);
    hookB.unmount();
  });

  it("recovers via exponential backoff when the 5-second session probe times out", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn<typeof globalThis.fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true }
          );
        })
    );
    vi.stubGlobal("fetch", fetchSpy);

    const hook = renderHook(() => useLiveEvents({ enabled: true }));
    expect(MockEventSource.instances).toHaveLength(1);

    act(() => {
      MockEventSource.instances[0]!.emit("error");
    });

    // Advance 5,000ms to fire the probe timeout -> must schedule reconnect (1,000ms backoff) instead of deadlocking
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(MockEventSource.instances).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(MockEventSource.instances).toHaveLength(2);
    hook.unmount();
  });
});
