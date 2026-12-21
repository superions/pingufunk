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
    let sonarrSeries: Array<{
      id: number;
      tvdbId: number;
      imdbId?: string;
      title: string;
      monitored: boolean;
    }> = [{ id: 10, tvdbId: 9001, title: "Snapshot Serie", monitored: true }];
    let sonarrEpisodes = [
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
    ];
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
            const tvdbParam = url.searchParams.get("tvdbId");
            if (tvdbParam !== null) {
              return Response.json(sonarrSeries.filter((s) => s.tvdbId === Number(tvdbParam)));
            }
            return Response.json(sonarrSeries);
          }
          if (url.pathname === "/api/v3/episode") {
            const seriesParam = url.searchParams.get("seriesId");
            if (seriesParam !== null) {
              return Response.json(
                sonarrEpisodes.filter((ep) => ep.seriesId === Number(seriesParam))
              );
            }
            return Response.json(sonarrEpisodes);
          }
        }
        if (url.hostname === "radarr.invalid") {
          if (!arrOnline) return new Response("Offline", { status: 503 });
          if (url.pathname === "/api/v3/movie") {
            const tmdbParam = url.searchParams.get("tmdbId");
            if (tmdbParam !== null) {
              return Response.json(radarrMovies.filter((m) => m.tmdbId === Number(tmdbParam)));
            }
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
      const now = new Date();
      const inTwoDays = new Date(now.getTime() + 2 * 86_400_000);
      const inTwentyDays = new Date(now.getTime() + 20 * 86_400_000);
      const expiredYesterday = new Date(now.getTime() - 86_400_000);
      const { saveStoredEnrichment } = await import("../../src/sources/enrichment-store");
      const { computeInventoryAvailability } = await import("@/orchestration/availability");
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
        findDownloadMetadataByVideoUrl: async () => null,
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
      expect(allAvail.series[0]?.matchExplainHref).toBe("/logs?tab=match&kind=series&tvdbId=9001");
      expect(allAvail.series[0]?.episodes).toHaveLength(1);
      expect(allAvail.series[0]?.episodes[0]).toMatchObject({
        seasonNumber: 1,
        episodeNumber: 1,
        title: "Folge Eins",
        status: "available",
        earliestAvailableUntil: inTwoDays.toISOString(),
        matchExplainHref: "/logs?tab=match&kind=series&tvdbId=9001&season=1&episode=1",
      });
      expect(allAvail.movies[0]?.earliestAvailableUntil).toBe(inTwentyDays.toISOString());
      expect(allAvail.movies[0]?.searchHref).toBe("/search?type=movies&q=Snapshot%20Film");
      expect(allAvail.movies[0]?.matchExplainHref).toBe("/logs?tab=match&kind=movie&tmdbId=555");

      // 5c. F2.1: Per-episode availability classifies ad_or_ov_only, not_found & exact YouTube bindings in-memory
      const { computeSeriesEpisodeAvailability } =
        await import("@/orchestration/episode-availability");
      const adUrl = "https://cdn.example/zdf/snapshot-serie-s01e02-ad.mp4";
      await saveStoredEnrichment(adUrl, {
        sourceModule: "zdf",
        audioLanguage: "de",
        originalVersion: false,
        audioDescription: true,
        signLanguage: false,
        clearSpeech: false,
        status: "ok",
        width: 1280,
        height: 720,
      });
      const { getStoredEnrichments, urlIdentityHash } =
        await import("../../src/sources/enrichment-store");
      const epEnrichmentMap = await getStoredEnrichments([adUrl]);
      const epBreakdown = computeSeriesEpisodeAvailability(
        9001,
        [
          { seasonNumber: 1, episodeNumber: 2, title: "Zweite Folge", airDate: "2026-01-17" },
          { seasonNumber: 1, episodeNumber: 3, title: "YouTube Folge", airDate: "2026-01-24" },
          { seasonNumber: 1, episodeNumber: 4, title: "Fehlende Folge", airDate: "2026-01-31" },
        ],
        [
          {
            channel: "ZDF",
            topic: "Snapshot Serie",
            title: "Snapshot Serie S01E02 (Audiodeskription)",
            description: "",
            duration: 2700,
            size: 100,
            filmlisteTimestamp: Math.floor(now.getTime() / 1000),
            url_website: "https://www.zdf.de/video/s01e02",
            url_video: adUrl,
            url_video_hd: "",
            url_video_low: "",
          },
          {
            channel: "YouTube",
            topic: "Snapshot Serie",
            title: "Unnumbered Upload",
            description: "",
            duration: 2700,
            size: 0,
            filmlisteTimestamp: Math.floor(now.getTime() / 1000),
            url_website: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            url_video: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            url_video_hd: "",
            url_video_low: "",
            sourceProviderId: "youtube",
            sourceRef: {
              version: 1,
              family: "youtube",
              videoId: "dQw4w9WgXcQ",
              channelId: "UC1234567890123456789012",
              playlistId: "PL1234567890123456",
              mappingRevision: "a".repeat(64),
              programme: { kind: "series", targetId: 9001, season: 1, episode: 3 },
              originalTitle: "Unnumbered Upload",
              selection: {
                videoFormat: "137",
                audioFormat: "140",
                audioTrack: "de",
                language: "de",
                width: 1920,
                height: 1080,
                duration: 2700,
              },
            },
          },
        ],
        (matched) => {
          if (matched.length === 0) {
            return { status: "not_found", badges: [], earliestAvailableUntil: null };
          }
          const isAdOnly = matched.every((m) => {
            const row = epEnrichmentMap.get(urlIdentityHash(m.url_video));
            return Boolean(row?.audioDescription);
          });
          return {
            status: isAdOnly ? "ad_or_ov_only" : "available",
            badges: matched.map((m) => ({
              source: m.sourceProviderId === "youtube" ? "YouTube" : m.channel,
              sourceModule: m.sourceProviderId === "youtube" ? "youtube" : "zdf",
              resolution: null,
              audioLanguage: "de",
              adOrOvOnly: isAdOnly,
              availableUntil: null,
              label: m.sourceProviderId === "youtube" ? "YouTube DE" : "ZDF nur AD",
              url: m.url_video,
            })),
            earliestAvailableUntil: null,
          };
        }
      );
      expect(epBreakdown.map((e) => [e.episodeNumber, e.status])).toEqual([
        [2, "ad_or_ov_only"],
        [3, "available"],
        [4, "not_found"],
      ]);
      expect(epBreakdown[1].matchExplainHref).toBe(
        "/logs?tab=match&kind=series&tvdbId=9001&season=1&episode=3"
      );

      // Long-running series (>50 missing episodes, e.g. Tatort 1970..2026) keep the newest 50 episodes.
      const sixtyEpisodes = Array.from({ length: 60 }, (_, idx) => ({
        seasonNumber: 1967 + idx,
        episodeNumber: 1,
        title: `Episode ${1967 + idx}`,
        airDate: `${1967 + idx}-12-20`,
      }));
      const cappedBreakdown = computeSeriesEpisodeAvailability(83214, sixtyEpisodes, [], () => ({
        status: "not_found",
        badges: [],
        earliestAvailableUntil: null,
      }));
      expect(cappedBreakdown).toHaveLength(50);
      expect(cappedBreakdown[0]?.seasonNumber).toBe(1977);
      expect(cappedBreakdown.at(-1)?.seasonNumber).toBe(2026);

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

      // 5d. Live Radarr/Sonarr fallback on snapshot miss ("Add + Search" before periodic sync)
      // must resolve newly added movies/series even with no TMDB API key, cache movie hits in
      // TmdbMovie for offline continuity, and degrade cleanly to null when Arr is offline.
      vi.stubEnv("PINGUFUNK_TMDB_READ_TOKEN", undefined);
      clearSettingsCache();
      radarrMovies = [
        ...radarrMovies,
        {
          id: 103,
          tmdbId: 888,
          imdbId: "tt0000888",
          title: "Eisgrab - Das Haus am Gletscher",
          originalTitle: "Eisgrab - Das Haus am Gletscher",
          year: 2026,
          runtime: 88,
          monitored: true,
          hasFile: false,
        },
      ];
      sonarrSeries = [
        ...sonarrSeries,
        { id: 11, tvdbId: 9002, imdbId: "tt0009002", title: "Neue Serie", monitored: true },
      ];
      sonarrEpisodes = [
        ...sonarrEpisodes,
        {
          id: 900201,
          seriesId: 11,
          seasonNumber: 1,
          episodeNumber: 1,
          title: "Pilot",
          airDate: "2026-02-01",
          airDateUtc: "2026-02-01T19:15:00Z",
          runtime: 45,
          monitored: true,
          hasFile: false,
        },
      ];
      const liveAddedMovie = await resolveMovie({ tmdbId: 888 }, new HttpRequestBudget());
      expect(liveAddedMovie).toMatchObject({
        tmdbId: 888,
        germanTitle: "Eisgrab - Das Haus am Gletscher",
        productionYear: 2026,
        runtime: 88,
      });
      const liveAddedSeries = await resolveSeries({ imdbId: "tt0009002" }, new HttpRequestBudget());
      expect(liveAddedSeries).toMatchObject({ id: 9002, name: "Neue Serie" });
      expect(liveAddedSeries?.episodes).toHaveLength(1);

      // Once cached from live Radarr, the newly added movie survives a subsequent Arr outage,
      // while an uncached miss degrades cleanly to null instead of throwing.
      arrOnline = false;
      clearMetadataCaches();
      expect((await resolveMovie({ tmdbId: 888 }, new HttpRequestBudget()))?.germanTitle).toBe(
        "Eisgrab - Das Haus am Gletscher"
      );
      expect(await resolveMovie({ tmdbId: 99999 }, new HttpRequestBudget())).toBeNull();
      expect(await resolveSeries({ tvdbId: 99999 }, new HttpRequestBudget())).toBeNull();
      arrOnline = true;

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
