import { afterEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import {
  createLiveEventsResponse,
  emitActivityRecorded,
  emitQueueUpdated,
  getLiveEventSubscriberCount,
  MAX_LIVE_EVENT_SUBSCRIBERS,
  resetLiveEventsForTests,
  setQueueThrottleMsForTests,
  subscribeLiveEvents,
} from "./live-events";
import { GET as getEventsRoute } from "@/app/api/events/route";

describe("live-events hub & SSE stream", () => {
  afterEach(() => {
    resetLiveEventsForTests();
  });

  it("throttles queue.updated bursts and flushes one trailing event", async () => {
    setQueueThrottleMsForTests(40);
    const received: string[] = [];
    const unsubscribe = subscribeLiveEvents((event) => {
      if (event.type === "queue.updated") {
        received.push(event.reason ?? "");
      }
    });
    expect(unsubscribe).not.toBeNull();

    emitQueueUpdated("first");
    emitQueueUpdated("second");
    emitQueueUpdated("third");
    expect(received).toEqual(["first"]);

    await new Promise((resolve) => setTimeout(resolve, 65));
    expect(received).toEqual(["first", "third"]);

    unsubscribe?.();
    expect(getLiveEventSubscriberCount()).toBe(0);
  });

  it("streams connected comment, live events and heartbeat, and cleans up on abort", async () => {
    setQueueThrottleMsForTests(0);
    const controller = new AbortController();
    const response = createLiveEventsResponse(controller.signal, { heartbeatMs: 25 });
    expect(response).not.toBeNull();
    expect(response!.headers.get("content-type")).toContain("text/event-stream");
    expect(response!.headers.get("cache-control")).toContain("no-store");
    expect(getLiveEventSubscriberCount()).toBe(1);

    const reader = response!.body!.getReader();
    const decoder = new TextDecoder();

    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain(": connected");

    emitQueueUpdated("paused");
    emitActivityRecorded({
      id: "act-1",
      timestamp: "2026-12-05T12:00:00.000Z",
      category: "download",
      type: "ui.queue.pause",
      target: "all",
      outcome: "ok",
    });

    let collected = "";
    const deadline = Date.now() + 500;
    while (
      Date.now() < deadline &&
      (!collected.includes("event: queue.updated") ||
        !collected.includes("event: activity.recorded") ||
        !collected.includes(": heartbeat"))
    ) {
      const next = await reader.read();
      if (next.done) break;
      collected += decoder.decode(next.value, { stream: true });
    }

    expect(collected).toContain("event: queue.updated");
    expect(collected).toContain("event: activity.recorded");
    expect(collected).toContain('"type":"ui.queue.pause"');
    expect(collected).toContain(": heartbeat");

    controller.abort();
    await reader.cancel();
    expect(getLiveEventSubscriberCount()).toBe(0);
  });

  it("enforces MAX_LIVE_EVENT_SUBSCRIBERS and answers HTTP 503 when saturated", async () => {
    const unsubs: Array<() => void> = [];
    for (let i = 0; i < MAX_LIVE_EVENT_SUBSCRIBERS; i++) {
      const unsub = subscribeLiveEvents(() => {});
      expect(unsub).not.toBeNull();
      unsubs.push(unsub!);
    }
    expect(getLiveEventSubscriberCount()).toBe(MAX_LIVE_EVENT_SUBSCRIBERS);

    const saturated = getEventsRoute(new NextRequest("http://localhost/api/events"));
    expect(saturated.status).toBe(503);

    for (const unsub of unsubs) unsub();
    expect(getLiveEventSubscriberCount()).toBe(0);
  });
});
