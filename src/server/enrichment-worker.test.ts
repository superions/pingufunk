import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogueEntry, CatalogueStore } from "@/catalogue/types";
import type { InventoryEpisodeSnapshot, InventorySeriesSnapshot } from "@/inventory/types";
import { logger } from "@/lib/logger";
import {
  clearEnrichmentMemoryState,
  isInNegativeCooldown,
  urlIdentityHash,
} from "@/sources/enrichment-store";
import type { SourceEnrichmentContext, SourceFacts, SourceModule } from "@/sources/types";
import type { ApiResultItem } from "@/types";

interface ObservedChunkCall {
  size: number;
  hasYoutube: boolean;
  hasMediathek: boolean;
  concurrency?: number;
  timeoutMs?: number;
  budgetAttempts?: number;
  budgetRemainingMs?: number;
}

const hoisted = vi.hoisted(() => {
  const defaultOkFacts = (sourceModule: "zdf" | "ard" | "youtube"): SourceFacts => ({
    sourceModule,
    audioLanguage: "de",
    originalVersion: false,
    audioDescription: false,
    signLanguage: false,
    clearSpeech: false,
    width: 1920,
    height: 1080,
    status: "ok",
  });

  const state = {
    chunkCalls: [] as ObservedChunkCall[],
    onAfterChunk: null as ((callIndex: number, call: ObservedChunkCall) => void) | null,
    settings: {} as Record<string, string | null>,
    expiringNotified: [] as unknown[],
    defaultStore: null as CatalogueStore | null,
    availabilityResult: { series: [], movies: [] } as {
      series: Array<{ tvdbId: number; title: string; earliestAvailableUntil: string | null }>;
      movies: Array<{ tmdbId: number; title: string; earliestAvailableUntil: string | null }>;
    },
    zdfHandler: async (
      _item: ApiResultItem,
      _ctx: SourceEnrichmentContext
    ): Promise<SourceFacts | null> => defaultOkFacts("zdf"),
    ardHandler: async (
      _item: ApiResultItem,
      _ctx: SourceEnrichmentContext
    ): Promise<SourceFacts | null> => defaultOkFacts("ard"),
    youtubeHandler: async (
      _item: ApiResultItem,
      _ctx: SourceEnrichmentContext
    ): Promise<SourceFacts | null> => defaultOkFacts("youtube"),
    wantedEpisodes: [] as Array<{
      series: Omit<InventorySeriesSnapshot, "episodes">;
      episode: InventoryEpisodeSnapshot;
    }>,
    cachedHashes: new Set<string>(),
    cachedRows: new Map<
      string,
      { status: "ok" | "unavailable" | "error"; sourceModule?: string; extraJson?: string | null }
    >(),
  };

  const zdfModule: SourceModule = {
    id: "zdf",
    displayName: "ZDF",
    name: "ZDF Synthetic",
    description: "",
    enrichmentProfile: {
      timeoutMs: 8_000,
      maxConcurrency: 5,
      fallbackToGeneric: true,
      warmupLane: "http",
    },
    matches: (item) => item.channel === "ZDF",
    enrich: (item, ctx) => state.zdfHandler(item, ctx),
  };

  const ardModule: SourceModule = {
    id: "ard",
    displayName: "ARD",
    name: "ARD Synthetic",
    description: "",
    enrichmentProfile: {
      timeoutMs: 4_000,
      maxConcurrency: 5,
      fallbackToGeneric: true,
      warmupLane: "http",
    },
    matches: (item) => item.channel === "ARD",
    enrich: (item, ctx) => state.ardHandler(item, ctx),
  };

  const youtubeModule: SourceModule = {
    id: "youtube",
    displayName: "YouTube",
    name: "YouTube Synthetic",
    description: "",
    enrichmentProfile: {
      timeoutMs: 10_000,
      maxConcurrency: 2,
      fallbackToGeneric: false,
      warmupLane: "subprocess",
    },
    matches: (item) => item.sourceProviderId === "youtube" || Boolean(item.sourceRef),
    enrich: (item, ctx) => state.youtubeHandler(item, ctx),
  };

  const modules: readonly SourceModule[] = [youtubeModule, zdfModule, ardModule];

  return { state, defaultOkFacts, modules, zdfModule, ardModule, youtubeModule };
});

vi.mock("@/lib/db", () => ({
  prisma: {
    sourceEnrichment: {
      findMany: async (args?: { where?: { urlHash?: { in?: string[] } } }) =>
        (args?.where?.urlHash?.in ?? [])
          .filter(
            (hash) => hoisted.state.cachedHashes.has(hash) || hoisted.state.cachedRows.has(hash)
          )
          .map((urlHash) => {
            const custom = hoisted.state.cachedRows.get(urlHash);
            return {
              urlHash,
              sourceModule: custom?.sourceModule ?? "zdf",
              audioLanguage: custom?.status === "unavailable" ? null : "de",
              subtitleLanguage: null,
              subtitleLanguagesJson: null,
              originalVersion: false,
              audioDescription: false,
              signLanguage: false,
              clearSpeech: false,
              width: custom?.status === "unavailable" ? null : 1920,
              height: custom?.status === "unavailable" ? null : 1080,
              availableUntil: null,
              extraJson: custom?.extraJson ?? null,
              status: custom?.status ?? "ok",
              enrichedAt: new Date(),
              expiresAt: new Date(Date.now() + 3_600_000),
            };
          }),
      upsert: async () => ({}),
    },
  },
}));

vi.mock("@/lib/settings", () => ({
  getSetting: async (key: string) => hoisted.state.settings[key] ?? null,
}));

vi.mock("@/lib/notifications", () => ({
  getWebhookConfig: async () => ({
    state: "enabled",
    url: "https://hook.example.invalid",
    token: null,
  }),
  notifyExpiringSoonItems: async (items: unknown[]) => {
    hoisted.state.expiringNotified.push(...items);
    return { sentCount: items.length, skippedDuplicates: 0 };
  },
}));

vi.mock("@/orchestration/availability", () => ({
  computeInventoryAvailability: async () => hoisted.state.availabilityResult,
}));

vi.mock("@/catalogue/store", () => ({
  getCatalogueStore: () => hoisted.state.defaultStore,
}));

vi.mock("@/inventory/store", () => ({
  listWantedArrEpisodes: async () => hoisted.state.wantedEpisodes,
  listArrMovieSnapshots: async () => [],
}));

vi.mock("@/sources/modules", () => ({
  sourceModules: hoisted.modules,
  getSourceModule: (id: string) =>
    hoisted.modules.find((mod) => mod.id === id) ?? hoisted.zdfModule,
  selectSourceModule: (item: ApiResultItem) =>
    hoisted.modules.find((mod) => mod.matches(item)) ?? hoisted.zdfModule,
}));

vi.mock("@/sources/registry", async () => {
  const actual = await vi.importActual<typeof import("@/sources/registry")>("@/sources/registry");
  return {
    ...actual,
    enrichSourceAudio: async (...args: Parameters<typeof actual.enrichSourceAudio>) => {
      const [items, budget, options] = args;
      const call: ObservedChunkCall = {
        size: items.length,
        hasYoutube: items.some(
          (item) => item.sourceProviderId === "youtube" || Boolean(item.sourceRef)
        ),
        hasMediathek: items.some((item) => item.sourceProviderId !== "youtube" && !item.sourceRef),
        concurrency: options?.concurrency,
        timeoutMs: options?.timeoutMs,
        budgetAttempts: budget?.remainingAttempts,
        budgetRemainingMs: budget ? Math.round(budget.deadlineAt - Date.now()) : undefined,
      };
      const callIndex = hoisted.state.chunkCalls.length;
      hoisted.state.chunkCalls.push(call);
      const result = await actual.enrichSourceAudio(...args);
      hoisted.state.onAfterChunk?.(callIndex, call);
      return result;
    },
  };
});

import {
  dispatchExpiringSoonNotifications,
  drainDemandQueue,
  enqueueDemandEnrichment,
  getEnrichmentWorkerStatus,
  startEnrichmentWorker,
  stopEnrichmentWorker,
  warmWantedInventoryEnrichment,
} from "./enrichment-worker";

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("Aborted"));
      },
      { once: true }
    );
  });
}

function makeCatalogueEntry(index: number): CatalogueEntry {
  return {
    id: `cat-zdf-${index}`,
    channel: "ZDF",
    topic: "Terra X",
    title: `Folge ${index}`,
    description: "",
    duration: 2700,
    size: 500,
    broadcastAt: 1_700_000_000 + index,
    catalogueUpdatedAt: 1_700_000_000 + index,
    urlWebsite: `https://www.zdf.de/dokumentation/terra-x/folge-${index}.html`,
    urlVideo: `https://nrodlzdf-a.akamaihd.net/none/terra-x-${index}.mp4`,
    urlVideoHd: "",
    urlVideoLow: "",
    urlSubtitle: "",
    isNew: false,
  };
}

function makeCatalogueStore(entries: CatalogueEntry[]): CatalogueStore {
  return {
    backend: "sqlite",
    replaceAll: async () => ({ itemCount: entries.length, durationMs: 1 }),
    applyDiff: async () => ({ upsertedCount: 0, itemCount: entries.length, durationMs: 1 }),
    touchSyncTimestamp: async () => undefined,
    recordSyncError: async () => undefined,
    search: async () => entries,
    recent: async () => entries,
    findDownloadMetadataByVideoUrl: async () => null,
    findSubtitleUrlByVideoUrl: async () => null,
    status: async () => ({
      backend: "sqlite",
      itemCount: entries.length,
      lastFullSyncAt: new Date().toISOString(),
      lastDiffSyncAt: null,
      fullEtag: null,
      fullLastModified: null,
      diffEtag: null,
      diffLastModified: null,
      lastError: null,
      updatedAt: new Date().toISOString(),
    }),
    close: async () => undefined,
  };
}

function makeMediathekItem(index: number): ApiResultItem {
  return {
    channel: "ZDF",
    topic: "Terra X",
    title: `Demand Episode ${index}`,
    description: "",
    filmlisteTimestamp: 1_700_000_000 + index,
    duration: 2700,
    size: 500,
    url_website: `https://www.zdf.de/video/demand-${index}`,
    url_video: `https://nrodlzdf-a.akamaihd.net/none/demand-${index}.mp4`,
    url_video_hd: "",
    url_video_low: "",
  };
}

function makeYoutubeItem(index: number, viaSourceRef: boolean): ApiResultItem {
  const videoId = `ytDemo${String(index).padStart(5, "0")}`;
  return {
    channel: "YouTube",
    topic: "Science Channel",
    title: `YouTube Video ${index}`,
    description: "",
    filmlisteTimestamp: 1_700_000_000 + index,
    duration: 1800,
    size: 0,
    url_website: `https://www.youtube.com/watch?v=${videoId}`,
    url_video: "",
    url_video_hd: "",
    url_video_low: "",
    ...(viaSourceRef
      ? {
          sourceRef: {
            version: 1 as const,
            family: "youtube" as const,
            videoId,
            channelId: "UCsynthetic000000000001",
            mappingRevision: "a".repeat(64),
            programme: { kind: "movie" as const, targetId: 1000 + index },
            originalTitle: `YouTube Video ${index}`,
          },
        }
      : { sourceProviderId: "youtube" as const }),
  };
}

describe("enrichment-worker chunking, lane isolation and cancellation", () => {
  beforeEach(() => {
    clearEnrichmentMemoryState();
    hoisted.state.cachedHashes.clear();
    hoisted.state.cachedRows.clear();
    hoisted.state.chunkCalls = [];
    hoisted.state.onAfterChunk = null;
    hoisted.state.settings = {};
    hoisted.state.expiringNotified = [];
    hoisted.state.availabilityResult = { series: [], movies: [] };
    hoisted.state.zdfHandler = async () => hoisted.defaultOkFacts("zdf");
    hoisted.state.ardHandler = async () => hoisted.defaultOkFacts("ard");
    hoisted.state.youtubeHandler = async () => hoisted.defaultOkFacts("youtube");
    hoisted.state.wantedEpisodes = [
      {
        series: {
          tvdbId: 77001,
          sonarrId: 1,
          title: "Terra X",
          aliases: [],
          seriesType: "standard",
          imdbId: null,
          tmdbId: null,
          tvMazeId: null,
          tvRageId: null,
          monitored: true,
          syncedAt: new Date(1_700_000_000_000),
        },
        episode: {
          sonarrEpisodeId: 101,
          seriesTvdbId: 77001,
          seasonNumber: 1,
          episodeNumber: 1,
          absoluteEpisodeNumber: null,
          title: "Folge 1",
          airDate: null,
          airDateUtc: null,
          runtimeMinutes: 45,
          monitored: true,
          hasFile: false,
          syncedAt: new Date(1_700_000_000_000),
        },
      },
    ];
  });

  afterEach(async () => {
    vi.useRealTimers();
    await stopEnrichmentWorker();
    clearEnrichmentMemoryState();
  });

  it("warms 15 simulated Mediathek candidates in 3-item chunks honoring per-module timeouts (8s ZDF vs 4s ARD) without EnrichmentTimeoutError", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      let active = 0;
      let peakActive = 0;
      const observedZdfTimeouts: number[] = [];
      const observedArdTimeouts: number[] = [];
      hoisted.state.zdfHandler = async (_item, ctx) => {
        active++;
        peakActive = Math.max(peakActive, active);
        if (ctx.timeoutMs !== undefined) observedZdfTimeouts.push(ctx.timeoutMs);
        try {
          await delayWithAbort(2_000, ctx.signal);
          return hoisted.defaultOkFacts("zdf");
        } finally {
          active--;
        }
      };
      hoisted.state.ardHandler = async (_item, ctx) => {
        active++;
        peakActive = Math.max(peakActive, active);
        if (ctx.timeoutMs !== undefined) observedArdTimeouts.push(ctx.timeoutMs);
        try {
          await delayWithAbort(1_000, ctx.signal);
          return hoisted.defaultOkFacts("ard");
        } finally {
          active--;
        }
      };

      const entries = Array.from({ length: 15 }, (_, i) =>
        i % 3 === 0
          ? {
              ...makeCatalogueEntry(i),
              channel: "ARD",
              urlWebsite: `https://www.ardmediathek.de/video/ard-${i}`,
              urlVideo: `https://cdn-storage.br.de/none/ard-${i}.mp4`,
            }
          : makeCatalogueEntry(i)
      );
      const store = makeCatalogueStore(entries);

      const warmPromise = warmWantedInventoryEnrichment({ store });
      await vi.runAllTimersAsync();
      const summary = await warmPromise;

      expect(summary).toEqual({ candidates: 15, enriched: 15 });
      expect(hoisted.state.chunkCalls.map((c) => c.size)).toEqual([3, 3, 3, 3, 3]);
      for (const call of hoisted.state.chunkCalls) {
        expect(call.concurrency).toBe(3);
        expect(call.timeoutMs).toBeUndefined();
        expect(call.budgetAttempts).toBe(24);
        expect(call.budgetRemainingMs).toBe(15_000);
      }
      expect(peakActive).toBe(3);
      expect(observedZdfTimeouts).toHaveLength(10);
      expect(observedZdfTimeouts.every((ms) => ms === 8_000)).toBe(true);
      expect(observedArdTimeouts).toHaveLength(5);
      expect(observedArdTimeouts.every((ms) => ms === 4_000)).toBe(true);
      expect(warnSpy).not.toHaveBeenCalled();
      for (const entry of entries) {
        expect(isInNegativeCooldown(urlIdentityHash(entry.urlVideo))).toBe(false);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("partitions YouTube items into isolated 2-item subprocess chunks in drainDemandQueue so yt-dlp never starves Mediathek HTTP items", async () => {
    vi.useFakeTimers();
    const completionOrder: string[] = [];

    hoisted.state.zdfHandler = async (item) => {
      completionOrder.push(`mediathek:${item.title}`);
      return hoisted.defaultOkFacts("zdf");
    };
    hoisted.state.youtubeHandler = async (item, ctx) => {
      await delayWithAbort(2_000, ctx.signal);
      completionOrder.push(`youtube:${item.title}`);
      return hoisted.defaultOkFacts("youtube");
    };

    // Interleave 8 Mediathek items with 3 YouTube items (both sourceProviderId and sourceRef forms).
    const interleaved: ApiResultItem[] = [
      makeYoutubeItem(0, false),
      makeMediathekItem(0),
      makeMediathekItem(1),
      makeYoutubeItem(1, true),
      makeMediathekItem(2),
      makeMediathekItem(3),
      makeMediathekItem(4),
      makeYoutubeItem(2, true),
      makeMediathekItem(5),
      makeMediathekItem(6),
      makeMediathekItem(7),
    ];

    expect(enqueueDemandEnrichment(interleaved)).toBe(11);
    const drainPromise = drainDemandQueue();
    await vi.runAllTimersAsync();
    const processed = await drainPromise;

    expect(processed).toBe(11);
    expect(hoisted.state.chunkCalls).toHaveLength(5);
    // Zero mixed chunks: Mediathek lane [3, 3, 2] runs separately from YouTube lane [2, 1].
    expect(hoisted.state.chunkCalls.every((c) => !(c.hasMediathek && c.hasYoutube))).toBe(true);

    const mediathekChunks = hoisted.state.chunkCalls.filter((c) => c.hasMediathek);
    const youtubeChunks = hoisted.state.chunkCalls.filter((c) => c.hasYoutube);
    expect(mediathekChunks.map((c) => c.size)).toEqual([3, 3, 2]);
    for (const chunk of mediathekChunks) {
      expect(chunk.concurrency).toBe(3);
      expect(chunk.timeoutMs).toBeUndefined();
      expect(chunk.budgetAttempts).toBe(24);
      expect(chunk.budgetRemainingMs).toBe(15_000);
    }
    expect(youtubeChunks.map((c) => c.size)).toEqual([2, 1]);
    for (const chunk of youtubeChunks) {
      expect(chunk.concurrency).toBe(2);
      expect(chunk.timeoutMs).toBe(10_000);
      expect(chunk.budgetAttempts).toBe(8);
      expect(chunk.budgetRemainingMs).toBe(15_000);
    }

    // All 8 Mediathek HTTP items completed before slow YouTube subprocesses ran.
    const lastMediathekIdx = completionOrder.findLastIndex((entry) =>
      entry.startsWith("mediathek:")
    );
    const firstYoutubeIdx = completionOrder.findIndex((entry) => entry.startsWith("youtube:"));
    expect(lastMediathekIdx).toBe(7);
    expect(firstYoutubeIdx).toBe(8);
  });

  it("stops chunk processing cleanly on AbortSignal between chunks in both warmup and demand queue", async () => {
    // 1. Warmup: abort right after chunk 1 completes -> chunks 2 & 3 never start.
    const warmController = new AbortController();
    hoisted.state.onAfterChunk = (callIndex) => {
      if (callIndex === 0) warmController.abort();
    };
    const entries = Array.from({ length: 15 }, (_, i) => makeCatalogueEntry(i));
    const warmResult = await warmWantedInventoryEnrichment({
      store: makeCatalogueStore(entries),
      signal: warmController.signal,
    });
    expect(hoisted.state.chunkCalls.map((c) => c.size)).toEqual([3]);
    expect(warmResult).toEqual({ candidates: 15, enriched: 3 });

    // 2. Demand queue: abort right after chunk 1 -> remaining Mediathek & YouTube chunks never start.
    hoisted.state.chunkCalls = [];
    const demandController = new AbortController();
    hoisted.state.onAfterChunk = (callIndex) => {
      if (callIndex === 0) demandController.abort();
    };
    const demandItems = [
      ...Array.from({ length: 12 }, (_, i) => makeMediathekItem(100 + i)),
      makeYoutubeItem(10, false),
      makeYoutubeItem(11, true),
    ];
    expect(enqueueDemandEnrichment(demandItems)).toBe(14);
    const processed = await drainDemandQueue(demandController.signal);
    expect(hoisted.state.chunkCalls.map((c) => c.size)).toEqual([3]);
    expect(processed).toBe(3);

    // 3. Mid-chunk abort cancels in-flight items promptly (< 200ms, never waiting 4s) without cooldown.
    hoisted.state.chunkCalls = [];
    hoisted.state.onAfterChunk = null;
    hoisted.state.settings = {};
    hoisted.state.expiringNotified = [];
    hoisted.state.availabilityResult = { series: [], movies: [] };
    const midController = new AbortController();
    const midItems = Array.from({ length: 8 }, (_, i) => makeMediathekItem(200 + i));
    let abortedSignalSeen = false;
    hoisted.state.zdfHandler = async (_item, ctx) => {
      midController.abort();
      if (ctx.signal?.aborted) {
        abortedSignalSeen = true;
        throw new Error("Aborted");
      }
      await new Promise<never>((_resolve, reject) => {
        ctx.signal?.addEventListener(
          "abort",
          () => {
            abortedSignalSeen = true;
            reject(new Error("Aborted"));
          },
          { once: true }
        );
      });
      return null;
    };
    const started = Date.now();
    expect(enqueueDemandEnrichment(midItems)).toBe(8);
    await drainDemandQueue(midController.signal);
    expect(Date.now() - started).toBeLessThan(250);
    expect(abortedSignalSeen).toBe(true);
    expect(hoisted.state.chunkCalls).toHaveLength(1);
    for (const item of midItems) {
      expect(isInNegativeCooldown(urlIdentityHash(item.url_video))).toBe(false);
    }
  });

  it("reschedules remaining demandQueue items even when the first 32-item batch is already cached", async () => {
    vi.useFakeTimers();
    startEnrichmentWorker();
    const cachedMediathek = Array.from({ length: 32 }, (_, i) => makeMediathekItem(300 + i));
    for (const item of cachedMediathek) {
      hoisted.state.cachedHashes.add(urlIdentityHash(item.url_video));
    }
    const trailingYoutube = [makeYoutubeItem(30, false), makeYoutubeItem(31, true)];
    expect(enqueueDemandEnrichment([...cachedMediathek, ...trailingYoutube])).toBe(34);

    // First 250ms tick pops the 32 already-cached items (pending=0) and must reschedule the tail.
    await vi.advanceTimersByTimeAsync(250);
    expect(hoisted.state.chunkCalls).toHaveLength(0);
    expect(getEnrichmentWorkerStatus().demandQueueSize).toBe(2);

    // Next 250ms tick drains the 2 trailing YouTube items in their dedicated YouTube lane.
    await vi.advanceTimersByTimeAsync(250);
    expect(hoisted.state.chunkCalls).toHaveLength(1);
    expect(hoisted.state.chunkCalls[0]).toMatchObject({
      size: 2,
      concurrency: 2,
      timeoutMs: 10_000,
    });
    expect(getEnrichmentWorkerStatus().demandQueueSize).toBe(0);
  });

  it("skips negatively-cached unavailable rows without wasting chunks and re-enriches corrupt YouTube ok rows lacking verified selection", async () => {
    const unavailableWarm = makeCatalogueEntry(901);
    const freshWarm = makeCatalogueEntry(902);
    hoisted.state.cachedRows.set(urlIdentityHash(unavailableWarm.urlVideo), {
      status: "unavailable",
      sourceModule: "zdf",
    });

    const warmRes = await warmWantedInventoryEnrichment({
      store: makeCatalogueStore([unavailableWarm, freshWarm]),
    });
    expect(warmRes).toEqual({ candidates: 2, enriched: 1 });
    expect(hoisted.state.chunkCalls).toHaveLength(1);
    expect(hoisted.state.chunkCalls[0].size).toBe(1);

    // Demand queue skips cached unavailable Mediathek rows, but re-probes a corrupt YouTube ok row
    // whose extraJson lacks a verified selection instead of silently dropping it.
    hoisted.state.chunkCalls = [];
    const unavailableDemand = makeMediathekItem(903);
    const corruptYoutube = makeYoutubeItem(904, true);
    hoisted.state.cachedRows.set(urlIdentityHash(unavailableDemand.url_video), {
      status: "unavailable",
      sourceModule: "zdf",
    });
    hoisted.state.cachedRows.set(urlIdentityHash(corruptYoutube.url_website), {
      status: "ok",
      sourceModule: "youtube",
      extraJson: null,
    });

    expect(enqueueDemandEnrichment([unavailableDemand, corruptYoutube])).toBe(2);
    const processed = await drainDemandQueue();
    expect(processed).toBe(1);
    expect(hoisted.state.chunkCalls).toHaveLength(1);
    expect(hoisted.state.chunkCalls[0]).toMatchObject({
      size: 1,
      hasYoutube: true,
      hasMediathek: false,
    });
  });

  it("prioritizes recently aired wanted series and never lets already-cached series starve later series out of the warmup cap", async () => {
    const oldSeriesEntries = Array.from({ length: 8 }, (_, i) => ({
      ...makeCatalogueEntry(1000 + i),
      topic: "Alte Serie",
      title: `Alte Folge ${i}`,
      urlVideo: `https://nrodlzdf-a.akamaihd.net/none/old-${i}.mp4`,
    }));
    const tatortEntries = [
      {
        ...makeCatalogueEntry(2001),
        topic: "Tatort",
        title: "Murot und das Gespenst",
        urlVideo: "https://nrodlzdf-a.akamaihd.net/none/tatort-murot.mp4",
      },
      {
        ...makeCatalogueEntry(2002),
        topic: "Tatort",
        title: "4 Finger",
        urlVideo: "https://nrodlzdf-a.akamaihd.net/none/tatort-4-finger.mp4",
      },
    ];
    // Mark all 8 entries of the older lower-tvdbId series as already cached.
    for (const entry of oldSeriesEntries) {
      hoisted.state.cachedHashes.add(urlIdentityHash(entry.urlVideo));
    }

    hoisted.state.wantedEpisodes = [
      {
        series: {
          tvdbId: 100,
          sonarrId: 1,
          title: "Alte Serie",
          aliases: [],
          seriesType: "standard",
          imdbId: null,
          tmdbId: null,
          tvMazeId: null,
          tvRageId: null,
          monitored: true,
          syncedAt: new Date(),
        },
        episode: {
          sonarrEpisodeId: 1001,
          seriesTvdbId: 100,
          seasonNumber: 1,
          episodeNumber: 1,
          absoluteEpisodeNumber: null,
          title: "Alte Folge",
          airDate: "2020-01-01",
          airDateUtc: new Date("2020-01-01T20:00:00Z"),
          runtimeMinutes: 45,
          monitored: true,
          hasFile: false,
          syncedAt: new Date(),
        },
      },
      {
        series: {
          tvdbId: 83214,
          sonarrId: 2,
          title: "Tatort",
          aliases: [],
          seriesType: "standard",
          imdbId: null,
          tmdbId: null,
          tvMazeId: null,
          tvRageId: null,
          monitored: true,
          syncedAt: new Date(),
        },
        episode: {
          sonarrEpisodeId: 2001,
          seriesTvdbId: 83214,
          seasonNumber: 2026,
          episodeNumber: 28,
          absoluteEpisodeNumber: null,
          title: "Murot und das Gespenst",
          airDate: "2026-12-20",
          airDateUtc: new Date("2026-12-20T19:15:00Z"),
          runtimeMinutes: 88,
          monitored: true,
          hasFile: false,
          syncedAt: new Date(),
        },
      },
    ];

    const queriedOrder: string[] = [];
    const perSeriesStore: CatalogueStore = {
      ...makeCatalogueStore([]),
      status: async () => ({
        backend: "sqlite",
        itemCount: oldSeriesEntries.length + tatortEntries.length,
        lastFullSyncAt: new Date().toISOString(),
        lastDiffSyncAt: null,
        fullEtag: null,
        fullLastModified: null,
        diffEtag: null,
        diffLastModified: null,
        lastError: null,
        updatedAt: new Date().toISOString(),
      }),
      search: async (q) => {
        const term = q.queries[0]?.query ?? "";
        queriedOrder.push(term);
        return term === "Tatort" ? tatortEntries : oldSeriesEntries;
      },
    };

    const result = await warmWantedInventoryEnrichment({
      store: perSeriesStore,
      maxCandidates: 4,
    });
    expect(queriedOrder[0]).toBe("Tatort");
    expect(result).toEqual({ candidates: 10, enriched: 2 });
    const status = getEnrichmentWorkerStatus();
    expect(status.lastWarmRunAt).not.toBeNull();
    expect(status.lastWarmCandidateCount).toBe(10);
    expect(status.lastWarmEnrichedCount).toBe(2);
  });

  it("decouples expiry notifications from warmWantedInventoryEnrichment onto an independent periodic trigger (E4.3)", async () => {
    vi.useFakeTimers();
    const soonIso = new Date(Date.now() + 2 * 86_400_000).toISOString();
    hoisted.state.settings["notifications.onExpiringSoon"] = "true";
    hoisted.state.settings["notifications.expiringDays"] = "3";
    hoisted.state.availabilityResult = {
      series: [{ tvdbId: 77001, title: "Terra X", earliestAvailableUntil: soonIso }],
      movies: [],
    };

    // 1. Running warmWantedInventoryEnrichment must NOT trigger expiry webhooks as a side effect.
    const store = makeCatalogueStore([makeCatalogueEntry(1)]);
    const warmPromise = warmWantedInventoryEnrichment({ store });
    await vi.runAllTimersAsync();
    expect(await warmPromise).toEqual({ candidates: 1, enriched: 1 });
    expect(hoisted.state.expiringNotified).toHaveLength(0);

    // 2. Independent dispatch triggers notifications cleanly.
    await dispatchExpiringSoonNotifications(store);
    expect(hoisted.state.expiringNotified).toHaveLength(1);
    expect(hoisted.state.expiringNotified[0]).toMatchObject({
      dedupKey: "series:77001",
      title: "Terra X",
      mediaType: "series",
    });

    // 3. Periodic interval in startEnrichmentWorker fires independently after 60m and stops cleanly.
    hoisted.state.defaultStore = store;
    hoisted.state.expiringNotified = [];
    startEnrichmentWorker();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(hoisted.state.expiringNotified).toHaveLength(1);

    await stopEnrichmentWorker();
    hoisted.state.expiringNotified = [];
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(hoisted.state.expiringNotified).toHaveLength(0);
  });

  it("catches transient errors inside drainDemandQueue without throwing unhandled rejections", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const prevHandler = hoisted.state.zdfHandler;
    hoisted.state.zdfHandler = async () => {
      throw new Error("Transient demand DB failure");
    };
    try {
      const { drainDemandQueue, enqueueDemandEnrichment } = await import("./enrichment-worker");
      expect(enqueueDemandEnrichment([makeMediathekItem(901)])).toBe(1);
      await expect(drainDemandQueue()).resolves.toBeGreaterThanOrEqual(0);
    } finally {
      hoisted.state.zdfHandler = prevHandler;
      warnSpy.mockRestore();
    }
  });
});
