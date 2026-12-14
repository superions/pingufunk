import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiResultItem } from "@/types";
import {
  clearDemandEnrichmentHandler,
  registerDemandEnrichmentHandler,
  triggerDemandEnrichment,
} from "./demand-enrichment-hook";
import {
  getEnrichmentWorkerStatus,
  startEnrichmentWorker,
  stopEnrichmentWorker,
} from "@/server/enrichment-worker";

function makeItem(id: string): ApiResultItem {
  return {
    channel: "ZDF",
    topic: "Test Show",
    title: `Episode ${id}`,
    description: "",
    duration: 1800,
    size: 0,
    filmlisteTimestamp: 1700000000,
    url_website: `https://www.zdf.de/video/${id}`,
    url_video: `https://nrodlzdf-a.akamaihd.net/none/${id}.mp4`,
    url_video_low: "",
    url_video_hd: "",
  };
}

describe("demand-enrichment-hook", () => {
  afterEach(async () => {
    await stopEnrichmentWorker();
    clearDemandEnrichmentHandler();
    vi.unstubAllEnvs();
  });

  it("no-ops safely when unregistered and survives separate module instances via globalThis", async () => {
    const sample = [makeItem("a1")];
    expect(triggerDemandEnrichment(sample)).toBe(0);

    const received: ApiResultItem[][] = [];
    registerDemandEnrichmentHandler((items) => {
      received.push(items);
      return items.length;
    });

    // Simulate separate Next.js instrumentation vs API route module graphs.
    vi.resetModules();
    const freshHook = await import("./demand-enrichment-hook");
    expect(freshHook.triggerDemandEnrichment(sample)).toBe(1);
    expect(received).toEqual([sample]);

    freshHook.clearDemandEnrichmentHandler();
    expect(freshHook.triggerDemandEnrichment(sample)).toBe(0);
  });

  it("wires startEnrichmentWorker and stopEnrichmentWorker idempotently with write-gate enforcement", async () => {
    const sample = [makeItem("w1")];

    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
    startEnrichmentWorker();
    expect(triggerDemandEnrichment(sample)).toBe(0);
    expect(getEnrichmentWorkerStatus().demandQueueSize).toBe(0);

    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    startEnrichmentWorker();
    expect(triggerDemandEnrichment(sample)).toBe(1);
    expect(getEnrichmentWorkerStatus().demandQueueSize).toBe(1);

    await stopEnrichmentWorker();
    await stopEnrichmentWorker(); // idempotent double-stop
    expect(triggerDemandEnrichment(sample)).toBe(0);
    expect(getEnrichmentWorkerStatus().demandQueueSize).toBe(0);
  });
});
