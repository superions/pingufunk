import { expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { selectedTestBackends } from "./backend-selection";

const pgUrl = process.env.PINGUFUNK_TEST_DATABASE_URL;

for (const provider of selectedTestBackends()) {
  it(`persists TmdbMovie/TvdbSeries caches and read-only ArrInventory snapshots with offline continuity and read-only guard on ${provider}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pingufunk-p2-meta-"));
    const pg = provider === "postgresql" ? new URL(pgUrl ?? "") : null;
    if (pg) {
      if (
        !["postgres:", "postgresql:"].includes(pg.protocol) ||
        !["localhost", "127.0.0.1"].includes(pg.hostname) ||
        pg.pathname !== "/pingufunk_qa"
      )
        throw Error("Disposable loopback PostgreSQL required");
      pg.searchParams.set("schema", "p2_metadata");
    }

    vi.stubEnv("DATABASE_URL", pg?.href ?? `file:${path.join(root, "meta.sqlite")}`);
    vi.stubEnv("DATABASE_URL_FILE", undefined);
    vi.stubEnv("DATABASE_PROVIDER", provider);
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    vi.stubEnv("PINGUFUNK_SONARR_API_KEY", "synthetic-sonarr-key");
    vi.stubEnv("PINGUFUNK_RADARR_API_KEY", "synthetic-radarr-key");
    vi.stubEnv("PINGUFUNK_TMDB_READ_TOKEN", "eyJsynthetic-tmdb-token");
    vi.stubEnv("SHOWS_URL", "");
    vi.resetModules();
    delete (globalThis as { prisma?: unknown }).prisma;

    expect(
      spawnSync(process.execPath, [path.resolve("scripts/database-migrate.mjs")], {
        env: process.env,
        encoding: "utf8",
        timeout: 30_000,
      }).status
    ).toBe(0);

    let arrOnline = true;
    let tmdbCalls = 0;
    let radarrMovies = [
      {
        id: 101,
        tmdbId: 555,
        imdbId: "tt0000555",
        title: "Snapshot Film",
        originalTitle: "Snapshot Film Original",
        year: 2023,
        runtime: 95,
        monitored: true,
        hasFile: false,
      },
      {
        id: 102,
        tmdbId: 556,
        imdbId: null,
        title: "Removed Later",
        originalTitle: "Removed Later",
        year: 0,
        runtime: 90,
        monitored: true,
        hasFile: true,
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.hostname === "api.themoviedb.org") {
          tmdbCalls++;
          return Response.json({
            id: 777,
            imdb_id: "tt0000777",
            title:
              url.searchParams.get("language") === "de-DE"
                ? "Persistenter Film"
                : "Persistent Movie",
            original_title: "Persistent Movie",
            runtime: 102,
            release_date: "2024-05-01",
          });
        }
        if (url.hostname === "sonarr.invalid") {
          if (!arrOnline) return new Response("Offline", { status: 503 });
          if (url.pathname === "/api/v3/series") {
            return Response.json([
              { id: 10, tvdbId: 9001, title: "Snapshot Serie", monitored: true },
            ]);
          }
          if (url.pathname === "/api/v3/episode") {
            return Response.json([
              {
                id: 900101,
                seriesId: 10,
                seasonNumber: 1,
                episodeNumber: 1,
                title: "Folge Eins",
                airDate: "2026-01-10",
                airDateUtc: "2026-01-10T19:15:00Z",
                runtime: 45,
                monitored: true,
                hasFile: false,
              },
            ]);
          }
        }
        if (url.hostname === "radarr.invalid") {
          if (!arrOnline) return new Response("Offline", { status: 503 });
          if (url.pathname === "/api/v3/movie") {
            return Response.json(radarrMovies);
          }
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const { prisma } = await import("../../src/lib/db");
    const { clearMetadataCaches } = await import("../../src/lib/cache");
    const { clearSettingsCache } = await import("../../src/lib/settings");
    const { resolveMovie, resolveSeries } = await import("../../src/metadata");
    const { syncArrInventory } = await import("../../src/inventory/sync");
    const { listWantedArrEpisodes, listArrMovieSnapshots, replaceSonarrSnapshot } =
      await import("../../src/inventory/store");
    const { HttpRequestBudget } = await import("../../src/lib/fetch-retry");

    try {
      await prisma.config.createMany({
        data: [
          { key: "integration.sonarr.enabled", value: "true" },
          { key: "integration.sonarr.url", value: "http://sonarr.invalid" },
          { key: "integration.radarr.enabled", value: "true" },
          { key: "integration.radarr.url", value: "http://radarr.invalid" },
        ],
      });
      clearSettingsCache();

      // 1. Sync Arr inventory snapshots
      const status1 = await syncArrInventory();
      expect(status1.sonarr.count).toBe(1);
      expect(status1.sonarr.missingCount).toBe(1);
      expect(status1.radarr.count).toBe(2);
      expect(status1.radarr.missingCount).toBe(1);
      expect(await listWantedArrEpisodes()).toHaveLength(1);

      // 2. Arr goes offline -> metadata facade serves persistent snapshot without error
      arrOnline = false;
      clearMetadataCaches();
      const offlineSeries = await resolveSeries({ tvdbId: 9001 }, new HttpRequestBudget());
      expect(offlineSeries?.name).toBe("Snapshot Serie");
      expect(offlineSeries?.episodes).toHaveLength(1);
      const offlineMovie = await resolveMovie({ tmdbId: 555 }, new HttpRequestBudget());
      expect(offlineMovie?.germanTitle).toBe("Snapshot Film");

      // 3. TmdbMovie DB persistence survives memory cache clear with zero extra TMDB API calls
      const beforeMovieCalls = tmdbCalls;
      const fetchedMovie = await resolveMovie({ tmdbId: 777 }, new HttpRequestBudget());
      expect(fetchedMovie?.germanTitle).toBe("Persistenter Film");
      expect(tmdbCalls - beforeMovieCalls).toBe(2); // original + de-DE
      clearMetadataCaches();
      const fromDb = await resolveMovie({ tmdbId: 777 }, new HttpRequestBudget());
      expect(fromDb?.germanTitle).toBe("Persistenter Film");
      expect(tmdbCalls - beforeMovieCalls).toBe(2);

      // 4. Arr comes back with one deleted movie -> snapshot removes deleted title
      arrOnline = true;
      radarrMovies = [radarrMovies[0]];
      await syncArrInventory();
      expect(await listArrMovieSnapshots()).toHaveLength(1);

      // 4b. Partial Sonarr sync retains series whose episode fetch failed instead of deleting them
      await replaceSonarrSnapshot([], new Date(), { retainTvdbIds: [9001] });
      expect(await prisma.arrSeries.count({ where: { tvdbId: 9001 } })).toBe(1);
      expect(await prisma.arrEpisode.count()).toBe(1);

      // 5. Read-only mode (PINGUFUNK_WRITES_ENABLED=0): reads work without DB writes
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      await syncArrInventory();
      expect(await prisma.tmdbMovie.count()).toBe(1);
      clearMetadataCaches();
      const roMovie = await resolveMovie({ tmdbId: 777 }, new HttpRequestBudget());
      expect(roMovie?.germanTitle).toBe("Persistenter Film");

      // 5b. Expiry Radar: earliestAvailableUntil, expiringSoonCount & expiringWithinDays filter
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      const now = new Date("2026-12-05T12:00:00.000Z");
      const inTwoDays = new Date(now.getTime() + 2 * 86_400_000);
      const inTwentyDays = new Date(now.getTime() + 20 * 86_400_000);
      const expiredYesterday = new Date(now.getTime() - 86_400_000);
      const { saveStoredEnrichment } = await import("../../src/sources/enrichment-store");
      const { computeInventoryAvailability } = await import("../../src/inventory/availability");
      const { GET: getInventoryRoute } = await import("../../src/app/api/inventory/route");
      const fakeStore = {
        backend: provider,
        status: async () => ({
          backend: provider,
          itemCount: 3,
          lastFullSyncAt: now.toISOString(),
          lastDiffSyncAt: null,
          fullEtag: null,
          fullLastModified: null,
          diffEtag: null,
          diffLastModified: null,
          lastError: null,
          updatedAt: now.toISOString(),
        }),
        search: async ({ queries }: { queries: Array<{ query: string }> }) => {
          const q = queries[0]?.query ?? "";
          if (q.includes("Snapshot Serie")) {
            return [
              {
                id: "cat-ser-1",
                channel: "ZDF",
                topic: "Snapshot Serie",
                title: "Folge 1 (läuft bald ab)",
                description: "",
                duration: 2700,
                size: 500_000_000,
                broadcastAt: Math.floor(now.getTime() / 1000),
                catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
                urlVideo: "https://cdn.example/zdf/snapshot-serie-ep1.mp4",
                urlVideoLow: "",
                urlVideoHd: "https://cdn.example/zdf/snapshot-serie-ep1-hd.mp4",
                urlSubtitle: "",
                urlWebsite: "https://www.zdf.de/video/snapshot-serie-ep1",
                isNew: false,
              },
              {
                id: "cat-ser-expired",
                channel: "ARD",
                topic: "Snapshot Serie",
                title: "Folge alt (abgelaufen)",
                description: "",
                duration: 2700,
                size: 500_000_000,
                broadcastAt: Math.floor(now.getTime() / 1000),
                catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
                urlVideo: "https://cdn.example/ard/snapshot-serie-expired.mp4",
                urlVideoLow: "",
                urlVideoHd: "",
                urlSubtitle: "",
                urlWebsite: "https://www.ardmediathek.de/video/expired",
                isNew: false,
              },
            ];
          }
          if (q.includes("Snapshot Film")) {
            return [
              {
                id: "cat-mov-1",
                channel: "ARTE",
                topic: "Snapshot Film",
                title: "Snapshot Film",
                description: "",
                duration: 5400,
                size: 1_500_000_000,
                broadcastAt: Math.floor(now.getTime() / 1000),
                catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
                urlVideo: "https://cdn.example/arte/snapshot-film.mp4",
                urlVideoLow: "",
                urlVideoHd: "",
                urlSubtitle: "",
                urlWebsite: "https://www.arte.tv/de/videos/snapshot-film/",
                isNew: false,
              },
            ];
          }
          return [];
        },
        recent: async () => [],
        findSubtitleUrlByVideoUrl: async () => null,
        replaceAll: async () => ({ itemCount: 0, durationMs: 0 }),
        applyDiff: async () => ({ upsertedCount: 0, itemCount: 0, durationMs: 0 }),
        touchSyncTimestamp: async () => {},
        recordSyncError: async () => {},
        close: async () => {},
      };

      await saveStoredEnrichment("https://cdn.example/zdf/snapshot-serie-ep1-hd.mp4", {
        sourceModule: "zdf",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        status: "ok",
        width: 1920,
        height: 1080,
        availableUntil: inTwoDays,
      });
      await saveStoredEnrichment("https://cdn.example/ard/snapshot-serie-expired.mp4", {
        sourceModule: "ard",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        status: "ok",
        availableUntil: expiredYesterday,
      });
      await saveStoredEnrichment("https://cdn.example/arte/snapshot-film.mp4", {
        sourceModule: "arte",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        status: "ok",
        availableUntil: inTwentyDays,
      });

      const allAvail = await computeInventoryAvailability({ store: fakeStore, now });
      expect(allAvail.summary.expiringSoonCount).toBe(1);
      expect(allAvail.series[0]?.earliestAvailableUntil).toBe(inTwoDays.toISOString());
      expect(allAvail.movies[0]?.earliestAvailableUntil).toBe(inTwentyDays.toISOString());
      expect(allAvail.movies[0]?.searchHref).toBe("/search?type=movies&q=Snapshot%20Film");

      const expiring7 = await computeInventoryAvailability({
        store: fakeStore,
        expiringWithinDays: 7,
        now,
      });
      expect(expiring7.series).toHaveLength(1);
      expect(expiring7.movies).toHaveLength(0);

      const badParam = await getInventoryRoute(
        new NextRequest("http://localhost/api/inventory?expiringWithinDays=99")
      );
      expect(badParam.status).toBe(400);

      // 6. Disabling Radarr clears stale snapshot
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      await prisma.config.update({
        where: { key: "integration.radarr.enabled" },
        data: { value: "false" },
      });
      clearSettingsCache();
      await syncArrInventory();
      expect(await prisma.arrMovie.count()).toBe(0);
    } finally {
      if (pg) {
        await prisma.sourceEnrichment.deleteMany();
        await prisma.arrEpisode.deleteMany();
        await prisma.arrSeries.deleteMany();
        await prisma.arrMovie.deleteMany();
        await prisma.tmdbMovie.deleteMany();
        await prisma.config.deleteMany();
      }
      await prisma.$disconnect();
      delete (globalThis as { prisma?: unknown }).prisma;
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.resetModules();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
}
