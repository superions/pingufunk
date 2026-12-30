import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HttpRequestBudget } from "@/lib/fetch-retry";

const settingValues: Record<string, string> = {
  "integration.sonarr.enabled": "true",
  "integration.sonarr.url": "http://sonarr:8989",
  "integration.sonarr.inventoryMaxMiB": "16",
  "integration.sonarr.tagFilter": "",
  "integration.radarr.enabled": "true",
  "integration.radarr.url": "http://radarr:7878",
  "integration.radarr.inventoryMaxMiB": "8",
  "integration.radarr.tagFilter": "",
  "inventory.includeCutoffUnmet": "false",
};

vi.mock("@/lib/settings", () => ({
  getSetting: async (key: string) => settingValues[key] ?? null,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    config: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
  },
}));

vi.mock("@/inventory/store", () => ({
  SONARR_PAYLOAD_HASH_KEY: "internal.inventory.sonarrPayloadHash",
  SONARR_LAST_SYNCED_AT_KEY: "internal.inventory.sonarrLastSyncedAt",
  RADARR_PAYLOAD_HASH_KEY: "internal.inventory.radarrPayloadHash",
  RADARR_LAST_SYNCED_AT_KEY: "internal.inventory.radarrLastSyncedAt",
  clearRadarrSnapshot: vi.fn(async () => undefined),
  clearSonarrSnapshot: vi.fn(async () => undefined),
  getInventoryCounts: vi.fn(async () => ({
    seriesCount: 0,
    episodeCount: 0,
    missingEpisodeCount: 0,
    movieCount: 0,
    missingMovieCount: 0,
    sonarrLastSyncedAt: null,
    radarrLastSyncedAt: null,
  })),
  replaceRadarrSnapshot: vi.fn(async () => undefined),
  replaceSonarrSnapshot: vi.fn(async () => undefined),
}));

import { clearMetadataCaches } from "@/lib/cache";
import { setHostLookupImplementationForTests } from "@/lib/ip-safety";
import { ArrRequestError, createReadOnlyArrJsonClient } from "@/lib/read-only-arr-client";
import { parseSonarrEpisodes, parseSonarrSeries } from "@/metadata/sonarr-metadata";
import { openSonarrSession } from "@/inventory/sonarr-provider";
import { getRadarrMonitoredMovies, parseRadarrMovie } from "@/inventory/radarr-provider";
import { diagnoseArrImport } from "@/inventory/arr-import-diagnostics";
import { stopInventorySync, syncArrInventory } from "@/inventory/sync";

beforeEach(() => {
  settingValues["integration.sonarr.inventoryMaxMiB"] = "16";
  settingValues["integration.sonarr.tagFilter"] = "";
  settingValues["integration.radarr.tagFilter"] = "";
  settingValues["inventory.includeCutoffUnmet"] = "false";
  clearMetadataCaches();
  vi.stubEnv("PINGUFUNK_SONARR_API_KEY", "synthetic-sonarr-key");
  vi.stubEnv("PINGUFUNK_RADARR_API_KEY", "synthetic-radarr-key");
});

afterEach(() => {
  setHostLookupImplementationForTests(null);
  clearMetadataCaches();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("accepts Radarr v7+ and Sonarr v5+ suffix versions in session and import diagnostics without system/status gates", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v3/system/status") {
        // Must never block on product version strings such as 5.0.0-develop or 7.1.0.99.
        throw new Error("system/status must not gate API v3 consumers");
      }
      if (url.hostname === "sonarr") {
        if (url.pathname === "/api/v3/series") {
          return Response.json([
            { id: 10, tvdbId: 1001, title: "Beispielserie", monitored: true },
            { id: -1, tvdbId: 0, title: "" }, // defective row must be skipped
          ]);
        }
        if (url.pathname === "/api/v3/episode") {
          return Response.json([
            {
              id: 501,
              seriesId: 10,
              seasonNumber: 0,
              episodeNumber: 0,
              title: "",
              monitored: true,
              hasFile: false,
            },
            {
              id: 502,
              seriesId: 10,
              seasonNumber: 1,
              episodeNumber: 1,
              title: "Pilotfolge",
              monitored: true,
              hasFile: false,
            },
            { id: 503, seriesId: 999, seasonNumber: 1, episodeNumber: 2, title: "Foreign" },
          ]);
        }
        if (url.pathname === "/api/v3/history") {
          return Response.json({
            page: 1,
            pageSize: 100,
            totalRecords: 2,
            records: [
              {
                downloadId: "job-sonarr-v5",
                eventType: "downloadFolderImported",
                seriesId: 10,
                episodeId: 502,
                data: { fileId: "77", importedPath: "/tv/Beispielserie/S01E01.mkv" },
              },
              {
                downloadId: "job-sonarr-v5",
                eventType: "grabbed",
                seriesId: 10,
                episodeId: 502,
                data: {},
              },
            ],
          });
        }
        if (url.pathname === "/api/v3/episodefile/77") {
          return Response.json({
            id: 77,
            seriesId: 10,
            size: 123_456,
            path: "/tv/Beispielserie/S01E01.mkv",
          });
        }
        if (url.pathname === "/api/v3/episode/502") {
          return Response.json({
            id: 502,
            seriesId: 10,
            hasFile: true,
            episodeFileId: 77,
            seasonNumber: 1,
            episodeNumber: 1,
          });
        }
      }
      if (url.hostname === "radarr") {
        if (url.pathname === "/api/v3/history") {
          return Response.json({
            page: 1,
            pageSize: 100,
            totalRecords: 2,
            records: [
              {
                downloadId: "job-radarr-v7",
                eventType: "downloadFolderImported",
                movieId: 20,
                data: { fileId: "88", importedPath: "/movies/Film (2026)/Film.mkv" },
              },
              {
                downloadId: "job-radarr-v7",
                eventType: "grabbed",
                movieId: 20,
                data: {},
              },
            ],
          });
        }
        if (url.pathname === "/api/v3/moviefile/88") {
          return Response.json({
            id: 88,
            movieId: 20,
            size: 987_654,
            path: "/movies/Film (2026)/Film.mkv",
          });
        }
        if (url.pathname === "/api/v3/movie/20") {
          return Response.json({
            id: 20,
            hasFile: true,
            movieFile: { id: 88, movieId: 20, size: 987_654 },
          });
        }
      }
      throw new Error(`Unexpected request: ${url}`);
    })
  );

  const session = await openSonarrSession();
  expect(session).not.toBeNull();
  const show = await session!.show(1001, new HttpRequestBudget());
  expect(show?.series.title).toBe("Beispielserie");
  expect(show?.episodes.map((e) => `${e.seasonNumber}:${e.episodeNumber}:${e.title}`)).toEqual([
    "0:0:",
    "1:1:Pilotfolge",
  ]);

  expect(await diagnoseArrImport("job-sonarr-v5", "sonarr")).toEqual({
    state: "reported_import",
    reason: "api_file_associated",
  });
  expect(await diagnoseArrImport("job-radarr-v7", "radarr")).toEqual({
    state: "reported_import",
    reason: "api_file_associated",
  });
});

it("isolates malformed rows in Radarr inventory, supports TBD movies (year: 0) and >2000 entries", async () => {
  const bulk = Array.from({ length: 2050 }, (_, index) => ({
    tmdbId: index + 1,
    imdbId: "",
    title: `Film ${index + 1}`,
    originalTitle: index === 0 ? "" : `Original ${index + 1}`,
    year: index === 0 ? 0 : 2020,
    runtime: 95,
    monitored: true,
  }));
  // Inject a malformed row alongside valid rows.
  const payload = [...bulk, { tmdbId: -5, title: "", monitored: true }, { notAMovie: true }];

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () => Response.json(payload))
  );

  const movies = await getRadarrMonitoredMovies(new HttpRequestBudget());
  expect(movies).toHaveLength(2050);
  expect(movies[0]).toMatchObject({
    tmdbId: 1,
    imdbId: null,
    title: "Film 1",
    germanTitle: "Film 1",
    productionYear: null,
  });
  expect(parseRadarrMovie({ tmdbId: 7, title: "TBD", year: 0 })).toMatchObject({
    tmdbId: 7,
    title: "TBD",
    germanTitle: "TBD",
    productionYear: null,
  });
});

it("skips malformed/duplicate Sonarr series and episode rows while keeping S00E00 and blank titles", () => {
  const series = parseSonarrSeries([
    { id: 1, tvdbId: 100, title: "Valid Series", monitored: true },
    { id: 1, tvdbId: 101, title: "Duplicate Local ID" },
    { id: 2, tvdbId: 100, title: "Duplicate TVDB ID" },
    { id: "bad", tvdbId: 102, title: "Invalid" },
  ]);
  expect(series).toHaveLength(1);
  expect(series[0].tvdbId).toBe(100);

  const episodes = parseSonarrEpisodes(
    [
      { id: 10, seriesId: 1, seasonNumber: 0, episodeNumber: 0, title: null, monitored: false },
      { id: 11, seriesId: 1, seasonNumber: 1, episodeNumber: 1, title: "   ", monitored: true },
      { id: 12, seriesId: 1, seasonNumber: 1, episodeNumber: 1, title: "Dup coord" },
      { id: 13, seriesId: 99, seasonNumber: 1, episodeNumber: 2, title: "Wrong series" },
      { id: 14, seriesId: 1, seasonNumber: -1, episodeNumber: 3, title: "Bad season" },
    ],
    1
  );
  expect(episodes).toHaveLength(2);
  expect(episodes[0]).toMatchObject({ seasonNumber: 0, episodeNumber: 0, title: "" });
  expect(episodes[1]).toMatchObject({ seasonNumber: 1, episodeNumber: 1, title: "" });
});

it("drains an in-flight syncArrInventory run in stopInventorySync and bounds hung syncs at 3s (P1.5)", async () => {
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");

  // 1. In-flight sync resolves cleanly -> stopInventorySync waits until completion.
  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  let fetchStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    fetchStarted = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () => {
      fetchStarted();
      await fetchGate;
      return Response.json([]);
    })
  );

  const inFlight = syncArrInventory();
  await startedPromise;
  let stopResolved = false;
  const stopPromise = stopInventorySync().then(() => {
    stopResolved = true;
  });
  await Promise.resolve();
  expect(stopResolved).toBe(false);

  releaseFetch();
  await stopPromise;
  await inFlight;
  expect(stopResolved).toBe(true);

  // 2. Hung sync does not block shutdown forever -> stopInventorySync resolves after 3s drain cap.
  vi.useFakeTimers();
  try {
    let hang = true;
    const hungResolvers: Array<() => void> = [];
    let hungStarted!: () => void;
    const hungStartedPromise = new Promise<void>((resolve) => {
      hungStarted = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(() => {
        if (!hang) return Promise.resolve(Response.json([]));
        return new Promise<Response>((resolve) => {
          hungStarted();
          hungResolvers.push(() => resolve(Response.json([])));
        });
      })
    );
    const hungSync = syncArrInventory();
    await hungStartedPromise;
    let boundedResolved = false;
    const boundedStop = stopInventorySync().then(() => {
      boundedResolved = true;
    });
    await vi.advanceTimersByTimeAsync(2_900);
    expect(boundedResolved).toBe(false);
    await vi.advanceTimersByTimeAsync(150);
    await boundedStop;
    expect(boundedResolved).toBe(true);
    // Clean up all hung promises so no open handles remain.
    hang = false;
    for (const resolveHung of hungResolvers) resolveHung();
    await hungSync;
  } finally {
    vi.useRealTimers();
  }
});

it("blocks cloud-metadata Arr targets (literal and DNS-rebinding) before fetch while permitting LAN Arr hosts (R1.1)", async () => {
  const fetchSpy = vi.fn<typeof globalThis.fetch>(async () => Response.json([]));
  vi.stubGlobal("fetch", fetchSpy);

  expect(() => createReadOnlyArrJsonClient("http://169.254.169.254", "synthetic-key")).toThrow(
    ArrRequestError
  );

  setHostLookupImplementationForTests(async () => [{ address: "169.254.169.254", family: 4 }]);
  const rebindClient = createReadOnlyArrJsonClient(
    "http://sonarr-rebind.example:8989",
    "synthetic-key"
  );
  await expect(rebindClient("api/v3/series")).rejects.toThrow(ArrRequestError);
  expect(fetchSpy).not.toHaveBeenCalled();

  setHostLookupImplementationForTests(async () => [{ address: "192.168.1.50", family: 4 }]);
  const lanClient = createReadOnlyArrJsonClient("http://sonarr-lan.example:8989", "synthetic-key");
  expect(await lanClient("api/v3/series")).toEqual([]);
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

it("accepts >5 MiB Sonarr series responses with raised inventoryMaxMiB and rejects above the configured cap (R2.4a)", async () => {
  // Build a >5.2 MiB Sonarr /api/v3/series payload (mimicking >1000 series with overviews/images).
  const filler = "x".repeat(4500);
  const largePayload = Array.from({ length: 1200 }, (_, idx) => ({
    id: idx + 1,
    tvdbId: 100_000 + idx,
    title: `Large Series ${idx + 1}`,
    monitored: idx < 2,
    overview: filler,
  }));
  const serialized = JSON.stringify(largePayload);
  expect(Buffer.byteLength(serialized, "utf8")).toBeGreaterThan(5 * 1024 * 1024);

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(serialized, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    )
  );

  // With integration.sonarr.inventoryMaxMiB = 16 (default), >5 MiB succeeds cleanly.
  settingValues["integration.sonarr.inventoryMaxMiB"] = "16";
  const sessionOk = await openSonarrSession();
  const series = await sessionOk!.inventory(new HttpRequestBudget(4, 15_000), true);
  expect(series).toHaveLength(1200);

  // With integration.sonarr.inventoryMaxMiB = 4, >5 MiB fails closed.
  clearMetadataCaches();
  settingValues["integration.sonarr.inventoryMaxMiB"] = "4";
  const sessionTight = await openSonarrSession();
  await expect(sessionTight!.inventory(new HttpRequestBudget(4, 15_000), true)).rejects.toThrow(
    "Optional episode metadata unavailable"
  );
});

it("skips episode fetches for unmonitored Sonarr series and fetches monitored series with bounded concurrency (R2.4a)", async () => {
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
  const requestedEpisodeSeriesIds: number[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const seriesPayload = [
    ...Array.from({ length: 8 }, (_, idx) => ({
      id: idx + 1,
      tvdbId: 20_000 + idx,
      title: `Monitored ${idx + 1}`,
      monitored: true,
    })),
    { id: 99, tvdbId: 29_999, title: "Unmonitored Show A", monitored: false },
    { id: 100, tvdbId: 30_000, title: "Unmonitored Show B", monitored: false },
  ];

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "radarr") return Response.json([]);
      if (url.pathname === "/api/v3/tag") return Response.json([]);
      if (url.pathname === "/api/v3/wanted/cutoff") {
        return Response.json({ page: 1, pageSize: 250, totalRecords: 0, records: [] });
      }
      if (url.pathname === "/api/v3/series") return Response.json(seriesPayload);
      if (url.pathname === "/api/v3/episode") {
        const seriesId = Number(url.searchParams.get("seriesId"));
        requestedEpisodeSeriesIds.push(seriesId);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight--;
        return Response.json([
          {
            id: seriesId * 100 + 1,
            seriesId,
            seasonNumber: 1,
            episodeNumber: 1,
            title: "Folge 1",
            monitored: true,
            hasFile: false,
          },
        ]);
      }
      throw new Error(`Unexpected request: ${url}`);
    })
  );

  await syncArrInventory();

  // Zero episode calls for unmonitored series 99 & 100.
  expect(requestedEpisodeSeriesIds.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(requestedEpisodeSeriesIds).not.toContain(99);
  expect(requestedEpisodeSeriesIds).not.toContain(100);
  // Bounded concurrency: parallel (>1) and capped at <= 5.
  expect(maxInFlight).toBeGreaterThan(1);
  expect(maxInFlight).toBeLessThanOrEqual(5);
});

it("parses Sonarr tags, profiles, seasons[].monitored, absolute/scene numbers and filters unreleased/untagged Radarr movies (R2.4b)", async () => {
  const series = parseSonarrSeries([
    {
      id: 7,
      tvdbId: 77777,
      title: "Anime Serie",
      monitored: true,
      seriesType: "anime",
      qualityProfileId: 4,
      languageProfileId: 2,
      tags: [1, 3],
      seasons: [
        { seasonNumber: 1, monitored: true },
        { seasonNumber: 2, monitored: false },
      ],
    },
  ]);
  expect(series[0]).toMatchObject({
    qualityProfileId: 4,
    languageProfileId: 2,
    tagIds: [1, 3],
    unmonitoredSeasons: [2],
  });

  const episodes = parseSonarrEpisodes(
    [
      {
        id: 701,
        seriesId: 7,
        seasonNumber: 2,
        episodeNumber: 3,
        absoluteEpisodeNumber: 27,
        sceneSeasonNumber: 2,
        sceneEpisodeNumber: 4,
        sceneAbsoluteEpisodeNumber: 28,
        title: "Folge 27",
        monitored: true,
        hasFile: false,
      },
    ],
    7
  );
  expect(episodes[0]).toMatchObject({
    absoluteEpisodeNumber: 27,
    sceneSeasonNumber: 2,
    sceneEpisodeNumber: 4,
    sceneAbsoluteEpisodeNumber: 28,
  });

  // Radarr live monitored lookup skips unreleased movies (!isAvailable) and applies tagFilter.
  settingValues["integration.radarr.tagFilter"] = "mediathek";
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v3/tag") {
        return Response.json([
          { id: 1, label: "mediathek" },
          { id: 2, label: "other" },
        ]);
      }
      if (url.pathname === "/api/v3/movie") {
        return Response.json([
          {
            id: 1,
            tmdbId: 101,
            title: "Tagged Released",
            monitored: true,
            isAvailable: true,
            tags: [1],
          },
          {
            id: 2,
            tmdbId: 102,
            title: "Tagged Unreleased",
            monitored: true,
            isAvailable: false,
            tags: [1],
          },
          {
            id: 3,
            tmdbId: 103,
            title: "Untagged Released",
            monitored: true,
            isAvailable: true,
            tags: [2],
          },
        ]);
      }
      throw new Error(`Unexpected request: ${url}`);
    })
  );

  const filtered = await getRadarrMonitoredMovies(new HttpRequestBudget());
  expect(filtered.map((m) => m.tmdbId)).toEqual([101]);
});
