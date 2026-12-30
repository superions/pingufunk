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
          if (url.pathname === "/3/tv/33804") {
            return Response.json({
              id: 33804,
              name: "Maria Wern",
              original_name: "Maria Wern",
              seasons: [{ season_number: 10 }],
              external_ids: { tvdb_id: 83172 },
              translations: {
                translations: [{ iso_639_1: "de", data: { name: "Maria Wern" } }],
              },
              alternative_titles: {
                results: [{ iso_3166_1: "DE", title: "Maria Wern, Kripo Gotland" }],
              },
            });
          }
          if (url.pathname === "/3/tv/33804/season/10") {
            return Response.json({
              episodes: [
                {
                  name: "Blutsbande",
                  season_number: 10,
                  episode_number: 1,
                  air_date: "2026-09-25",
                  runtime: 87,
                },
              ],
            });
          }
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
            ...(url.searchParams.get("append_to_response") === "alternative_titles"
              ? {
                  alternative_titles: {
                    titles: [{ iso_3166_1: "DE", title: "Persistenter Film Alias" }],
                  },
                }
              : {}),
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
      expect(fetchedMovie?.aliases).toEqual(["Persistenter Film Alias"]);
      expect(tmdbCalls - beforeMovieCalls).toBe(2); // original+alternative_titles + de-DE
      clearMetadataCaches();
      const fromDb = await resolveMovie({ tmdbId: 777 }, new HttpRequestBudget());
      expect(fromDb?.germanTitle).toBe("Persistenter Film");
      expect(fromDb?.aliases).toEqual(["Persistenter Film Alias"]);
      expect(tmdbCalls - beforeMovieCalls).toBe(2);

      // 3a. R2.3: TvdbEpisode.absoluteNumber round-trips cleanly across SQLite and PostgreSQL.
      await prisma.tvdbSeries.create({
        data: {
          id: 99123,
          name: "Anime Test",
          germanName: "Anime Test DE",
          slug: "tmdb:de",
          aliases: "[]",
          expiresAt: new Date(Date.now() + 86_400_000),
          episodes: {
            create: [
              {
                seasonNumber: 2,
                episodeNumber: 3,
                absoluteNumber: 27,
                name: "Folge Siebenundzwanzig",
                runtime: 24,
              },
            ],
          },
        },
      });
      const { readPersistentTvdbSeries } = await import("../../src/metadata/series");
      const reloadedAnime = await readPersistentTvdbSeries(99123);
      expect(reloadedAnime?.episodes[0]).toMatchObject({
        seasonNumber: 2,
        episodeNumber: 3,
        absoluteNumber: 27,
        name: "Folge Siebenundzwanzig",
      });
      await prisma.tvdbEpisode.deleteMany({ where: { seriesId: 99123 } });
      await prisma.tvdbSeries.deleteMany({ where: { id: 99123 } });

      // 3b. S2.2: Persisted TvdbSeries (slug = "tmdb:de") survives cache clear and merges
      // cross-language Sonarr English episodes on exact airDay without blocking coordinates.
      const beforeSeriesTmdbCalls = tmdbCalls;
      await prisma.arrSeries.create({
        data: {
          sonarrId: 42,
          tvdbId: 83172,
          tmdbId: 33804,
          title: "Maria Wern",
          monitored: true,
          seriesType: "standard",
          aliasesJson: "[]",
          syncedAt: new Date(),
        },
      });
      await prisma.arrEpisode.create({
        data: {
          sonarrEpisodeId: 8317201,
          seriesTvdbId: 83172,
          seasonNumber: 10,
          episodeNumber: 1,
          title: "Blood-bound",
          airDate: "2026-09-25",
          airDateUtc: new Date("2026-09-25T19:00:00Z"),
          runtimeMinutes: 87,
          monitored: true,
          hasFile: false,
        },
      });
      const resolvedCold = await resolveSeries({ tvdbId: 83172 }, new HttpRequestBudget());
      expect(tmdbCalls - beforeSeriesTmdbCalls).toBe(2); // direct /tv/33804 + /season/10 (skips /find)
      expect(resolvedCold?.aliases.map((a) => a.name)).toContain("Maria Wern, Kripo Gotland");
      expect(resolvedCold?.sonarrBlockedCoordinates).toEqual([]);
      expect(resolvedCold?.episodes[0]).toMatchObject({
        name: "Blutsbande",
        alternateNames: ["Blood-bound"],
      });
      const persistedRow = await prisma.tvdbSeries.findUnique({ where: { id: 83172 } });
      expect(persistedRow?.slug).toBe("tmdb:de");

      // Reload strictly from persistent DB (0 additional TMDB HTTP calls) -> still merges cleanly!
      clearMetadataCaches();
      const resolvedWarmDb = await resolveSeries({ tvdbId: 83172 }, new HttpRequestBudget());
      expect(tmdbCalls - beforeSeriesTmdbCalls).toBe(2);
      expect(resolvedWarmDb?.episodeNameLanguage).toBe("de");
      expect(resolvedWarmDb?.sonarrBlockedCoordinates).toEqual([]);
      expect(resolvedWarmDb?.episodes[0]).toMatchObject({
        name: "Blutsbande",
        alternateNames: ["Blood-bound"],
      });
      await prisma.arrEpisode.deleteMany({ where: { seriesTvdbId: 83172 } });
      await prisma.arrSeries.deleteMany({ where: { tvdbId: 83172 } });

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

      // 5e. S3.1: explainMatch reports exact topic-mismatch cause before ruleset creation and
      // immediately matches all 4 S10 episodes (incl. runtime: 0/null via S2.1) after POST /api/rulesets
      // without restarting, while still rejecting S08E01 (44m vs 88m) in Stage 3.
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      const { explainMatch } = await import("../../src/matching/explain");
      const { POST: postRulesetRoute, DELETE: deleteRulesetRoute } =
        await import("../../src/app/api/rulesets/route");

      await prisma.arrSeries.create({
        data: {
          sonarrId: 50,
          tvdbId: 83179,
          title: "Maria Wern",
          monitored: true,
          seriesType: "standard",
          aliasesJson: "[]",
          syncedAt: now,
        },
      });
      await prisma.arrEpisode.createMany({
        data: [
          {
            sonarrEpisodeId: 8317900,
            seriesTvdbId: 83179,
            seasonNumber: 8,
            episodeNumber: 1,
            title: "Short Ep",
            airDate: "2021-01-01",
            airDateUtc: new Date("2021-01-01T19:00:00Z"),
            runtimeMinutes: 44,
            monitored: true,
            hasFile: false,
          },
          {
            sonarrEpisodeId: 8317901,
            seriesTvdbId: 83179,
            seasonNumber: 10,
            episodeNumber: 1,
            title: "English Ep 1",
            airDate: "2026-09-01",
            airDateUtc: new Date("2026-09-01T19:00:00Z"),
            runtimeMinutes: 87,
            monitored: true,
            hasFile: false,
          },
          {
            sonarrEpisodeId: 8317902,
            seriesTvdbId: 83179,
            seasonNumber: 10,
            episodeNumber: 2,
            title: "English Ep 2",
            airDate: "2026-09-08",
            airDateUtc: new Date("2026-09-08T19:00:00Z"),
            runtimeMinutes: 87,
            monitored: true,
            hasFile: false,
          },
          {
            sonarrEpisodeId: 8317903,
            seriesTvdbId: 83179,
            seasonNumber: 10,
            episodeNumber: 3,
            title: "English Ep 3",
            airDate: "2026-09-15",
            airDateUtc: new Date("2026-09-15T19:00:00Z"),
            runtimeMinutes: null,
            monitored: true,
            hasFile: false,
          },
          {
            sonarrEpisodeId: 8317904,
            seriesTvdbId: 83179,
            seasonNumber: 10,
            episodeNumber: 4,
            title: "English Ep 4",
            airDate: "2026-09-22",
            airDateUtc: new Date("2026-09-22T19:00:00Z"),
            runtimeMinutes: 0,
            monitored: true,
            hasFile: false,
          },
        ],
      });

      const mariaWernStore: typeof fakeStore = {
        ...fakeStore,
        search: async ({ queries }: { queries: Array<{ query: string }> }) => {
          const q = queries[0]?.query ?? "";
          if (!q.includes("Maria Wern")) return [];
          return [
            {
              id: "mw-1",
              channel: "ARD",
              topic: "Maria Wern, Kripo Gotland",
              title: "Blutsbande (S10/E01)",
              description: "",
              duration: 87 * 60,
              size: 1_500_000_000,
              broadcastAt: Math.floor(now.getTime() / 1000),
              catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
              urlVideo: "https://cdn.example/ard/mw-s10e01.mp4",
              urlVideoLow: "",
              urlVideoHd: "",
              urlSubtitle: "",
              urlWebsite: "https://www.ardmediathek.de/video/mw/1",
              isNew: false,
            },
            {
              id: "mw-2",
              channel: "ARD",
              topic: "Maria Wern, Kripo Gotland",
              title: "Folge Zwei (S10/E02)",
              description: "",
              duration: 88 * 60,
              size: 1_500_000_000,
              broadcastAt: Math.floor(now.getTime() / 1000),
              catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
              urlVideo: "https://cdn.example/ard/mw-s10e02.mp4",
              urlVideoLow: "",
              urlVideoHd: "",
              urlSubtitle: "",
              urlWebsite: "https://www.ardmediathek.de/video/mw/2",
              isNew: false,
            },
            {
              id: "mw-3",
              channel: "ARD",
              topic: "Maria Wern, Kripo Gotland",
              title: "Folge Drei (S10/E03)",
              description: "",
              duration: 88 * 60,
              size: 1_500_000_000,
              broadcastAt: Math.floor(now.getTime() / 1000),
              catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
              urlVideo: "https://cdn.example/ard/mw-s10e03.mp4",
              urlVideoLow: "",
              urlVideoHd: "",
              urlSubtitle: "",
              urlWebsite: "https://www.ardmediathek.de/video/mw/3",
              isNew: false,
            },
            {
              id: "mw-4",
              channel: "ARD",
              topic: "Maria Wern, Kripo Gotland",
              title: "Folge Vier (S10/E04)",
              description: "",
              duration: 87 * 60,
              size: 1_500_000_000,
              broadcastAt: Math.floor(now.getTime() / 1000),
              catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
              urlVideo: "https://cdn.example/ard/mw-s10e04.mp4",
              urlVideoLow: "",
              urlVideoHd: "",
              urlSubtitle: "",
              urlWebsite: "https://www.ardmediathek.de/video/mw/4",
              isNew: false,
            },
            {
              id: "mw-bad-s08",
              channel: "ARD",
              topic: "Maria Wern, Kripo Gotland",
              title: "Spielfilm (S08/E01)",
              description: "",
              duration: 88 * 60,
              size: 1_500_000_000,
              broadcastAt: Math.floor(now.getTime() / 1000),
              catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
              urlVideo: "https://cdn.example/ard/mw-s08e01.mp4",
              urlVideoLow: "",
              urlVideoHd: "",
              urlSubtitle: "",
              urlWebsite: "https://www.ardmediathek.de/video/mw/8",
              isNew: false,
            },
          ];
        },
      };

      // Before ruleset: topic mismatch reported accurately in explainMatch AND inventory availability
      const beforeRule = await explainMatch(
        { kind: "series", tvdbId: 83179 },
        { store: mariaWernStore }
      );
      expect(beforeRule.matchedCount).toBe(0);
      expect(beforeRule.candidates[0]?.rejectionReason).toBe(
        "Thema „Maria Wern, Kripo Gotland“ nicht der Serie zugeordnet"
      );

      // S3.2: Inventory availability marks unmatchable topic-mismatch hits as `match_blocked`
      // (never green available, earliestAvailableUntil: null, excluded from expiringSoonCount & available filter).
      await saveStoredEnrichment("https://cdn.example/ard/mw-s10e01.mp4", {
        sourceModule: "ard",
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
      const availBlocked = await computeInventoryAvailability({
        store: mariaWernStore,
        type: "series",
        now,
      });
      const mwBlocked = availBlocked.series.find((s) => s.tvdbId === 83179);
      expect(mwBlocked).toMatchObject({
        status: "match_blocked",
        blockReason: "topic_mismatch",
        earliestAvailableUntil: null,
        sources: [],
      });
      expect(
        mwBlocked?.episodes.find((e) => e.seasonNumber === 10 && e.episodeNumber === 1)
      ).toMatchObject({
        status: "match_blocked",
        blockReason: "topic_mismatch",
        earliestAvailableUntil: null,
      });
      expect(availBlocked.summary.expiringSoonCount).toBe(0);
      const availOnlyBefore = await computeInventoryAvailability({
        store: mariaWernStore,
        type: "series",
        availability: "available",
        now,
      });
      expect(availOnlyBefore.series.some((s) => s.tvdbId === 83179)).toBe(false);

      // Save ruleset via POST /api/rulesets -> immediate propagation without restart
      const createdRes = await postRulesetRoute(
        new NextRequest("http://localhost/api/rulesets", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://localhost",
            Host: "localhost",
          },
          body: JSON.stringify({
            topic: "Maria Wern, Kripo Gotland",
            tvdbId: 83179,
            showName: "Maria Wern",
            matchingStrategy: "SeasonAndEpisodeNumber",
            seasonRegex: String.raw`\(S(\d{1,4})/E\d{1,4}\)`,
            episodeRegex: String.raw`\(S\d{1,4}/E(\d{1,4})\)`,
            filters: [],
            titleRegexRules: [],
          }),
        })
      );
      expect(createdRes.status).toBe(201);
      const createdRule = (await createdRes.json()) as { id: string };

      const afterRule = await explainMatch(
        { kind: "series", tvdbId: 83179 },
        { store: mariaWernStore }
      );
      expect(afterRule.matchedCount).toBe(4);
      const rejectedS08 = afterRule.candidates.find((c) => c.title.includes("S08/E01"));
      expect(rejectedS08?.verdict).toBe("rejected");
      expect(rejectedS08?.rejectionReason).toContain("Laufzeit außerhalb Toleranz");

      // S3.2: After ruleset creation -> S10E01..S10E04 become `available` (with S10E01 expiry),
      // while S08E01 (44m vs 88m) stays honestly `match_blocked` (`runtime_mismatch`)!
      const availAfter = await computeInventoryAvailability({
        store: mariaWernStore,
        type: "series",
        now,
      });
      const mwAfter = availAfter.series.find((s) => s.tvdbId === 83179);
      expect(mwAfter?.status).toBe("available");
      expect(mwAfter?.earliestAvailableUntil).toBe(inTwoDays.toISOString());
      expect(availAfter.summary.expiringSoonCount).toBe(1);
      expect(
        mwAfter?.episodes.find((e) => e.seasonNumber === 8 && e.episodeNumber === 1)
      ).toMatchObject({
        status: "match_blocked",
        blockReason: "runtime_mismatch",
      });
      expect(
        mwAfter?.episodes.find((e) => e.seasonNumber === 10 && e.episodeNumber === 3)?.status
      ).toBe("available");

      // S3.2: Even when E01/E02 are already downloaded (`hasFile: true`, 87 min), batched
      // `prisma.arrEpisode` season runtimes allow wanted E03 (`hasFile: false`, runtime: null) to stay `available`.
      await prisma.arrEpisode.updateMany({
        where: { seriesTvdbId: 83179, seasonNumber: 10, episodeNumber: { in: [1, 2] } },
        data: { hasFile: true },
      });
      const availWithOwnedSiblings = await computeInventoryAvailability({
        store: mariaWernStore,
        type: "series",
        now,
      });
      const mwOwned = availWithOwnedSiblings.series.find((s) => s.tvdbId === 83179);
      expect(
        mwOwned?.episodes.find((e) => e.seasonNumber === 10 && e.episodeNumber === 3)?.status
      ).toBe("available");

      // Clean up temporary series & ruleset
      const delRes = await deleteRulesetRoute(
        new NextRequest(`http://localhost/api/rulesets?id=${createdRule.id}`, {
          method: "DELETE",
          headers: { Origin: "http://localhost", Host: "localhost" },
        })
      );
      expect(delRes.status).toBe(200);
      await prisma.arrEpisode.deleteMany({ where: { seriesTvdbId: 83179 } });
      await prisma.arrSeries.deleteMany({ where: { tvdbId: 83179 } });

      // S3.2 negative case: an unrelated monitored series whose full-text search hits a different
      // programme without matching any wanted episode stays `not_found`, never false-positive `match_blocked`.
      await prisma.arrSeries.create({
        data: {
          sonarrId: 51,
          tvdbId: 83180,
          title: "Dark",
          monitored: true,
          seriesType: "standard",
          aliasesJson: "[]",
          syncedAt: now,
        },
      });
      await prisma.arrEpisode.create({
        data: {
          sonarrEpisodeId: 8318001,
          seriesTvdbId: 83180,
          seasonNumber: 1,
          episodeNumber: 1,
          title: "Geheimnisse",
          airDate: "2017-12-01",
          airDateUtc: new Date("2017-12-01T19:00:00Z"),
          runtimeMinutes: 52,
          monitored: true,
          hasFile: false,
        },
      });
      const unrelatedStore: typeof fakeStore = {
        ...fakeStore,
        search: async ({ queries }: { queries: Array<{ query: string }> }) => {
          if (!(queries[0]?.query ?? "").includes("Dark")) return [];
          return [
            {
              id: "unrelated-1",
              channel: "ZDF",
              topic: "Kulturzeit",
              title: "Dark Tourism in Europa",
              description: "",
              duration: 2700,
              size: 500_000_000,
              broadcastAt: Math.floor(now.getTime() / 1000),
              catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
              urlVideo: "https://cdn.example/zdf/kulturzeit-dark.mp4",
              urlVideoLow: "",
              urlVideoHd: "",
              urlSubtitle: "",
              urlWebsite: "https://www.zdf.de/kulturzeit/dark",
              isNew: false,
            },
          ];
        },
      };
      const unrelatedAvail = await computeInventoryAvailability({
        store: unrelatedStore,
        type: "series",
        now,
      });
      expect(unrelatedAvail.series.find((s) => s.tvdbId === 83180)?.status).toBe("not_found");
      await prisma.arrEpisode.deleteMany({ where: { seriesTvdbId: 83180 } });
      await prisma.arrSeries.deleteMany({ where: { tvdbId: 83180 } });

      // Movie inventory parity: sequel/short-clip noise -> not_found; exact-title year/runtime
      // conflicts -> match_blocked without inflating expiringSoonCount or available filters;
      // unavailable SourceEnrichment on an otherwise verified movie -> not_found.
      await prisma.arrMovie.createMany({
        data: [
          {
            tmdbId: 607,
            radarrId: 1607,
            imdbId: "tt0119654",
            title: "Men in Black",
            originalTitle: "Men in Black",
            aliasesJson: JSON.stringify(["MIB - Men in Black"]),
            year: 1997,
            runtimeMinutes: 98,
            monitored: true,
            hasFile: false,
            syncedAt: now,
          },
          {
            tmdbId: 7001,
            radarrId: 17001,
            imdbId: "tt0007001",
            title: "Der Klassiker",
            originalTitle: "Der Klassiker",
            aliasesJson: "[]",
            year: 1978,
            runtimeMinutes: 95,
            monitored: true,
            hasFile: false,
            syncedAt: now,
          },
          {
            tmdbId: 7002,
            radarrId: 17002,
            imdbId: "tt0007002",
            title: "Der Laufzeitfall",
            originalTitle: "Der Laufzeitfall",
            aliasesJson: "[]",
            year: 2024,
            runtimeMinutes: 120,
            monitored: true,
            hasFile: false,
            syncedAt: now,
          },
          {
            tmdbId: 7003,
            radarrId: 17003,
            imdbId: "tt0007003",
            title: "Ohne Laufzeit",
            originalTitle: "Ohne Laufzeit",
            aliasesJson: "[]",
            year: 2024,
            runtimeMinutes: null,
            monitored: true,
            hasFile: false,
            syncedAt: now,
          },
          {
            tmdbId: 7004,
            radarrId: 17004,
            imdbId: "tt0007004",
            title: "Gesperrter Film",
            originalTitle: "Gesperrter Film",
            aliasesJson: "[]",
            year: 2024,
            runtimeMinutes: 90,
            monitored: true,
            hasFile: false,
            syncedAt: now,
          },
        ],
      });
      await saveStoredEnrichment("https://cdn.example/zdf/mib3.mp4", {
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
      await saveStoredEnrichment("https://cdn.example/swr/black-forest.mp4", {
        sourceModule: "ard",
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
      await saveStoredEnrichment("https://cdn.example/zdf/klassiker-2023.mp4", {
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
      await saveStoredEnrichment("https://cdn.example/ard/gesperrt.mp4", {
        sourceModule: "ard",
        audioLanguage: null,
        originalVersion: false,
        audioDescription: false,
        signLanguage: false,
        clearSpeech: false,
        status: "unavailable",
      });

      const movieParityStore: typeof fakeStore = {
        ...fakeStore,
        search: async ({ queries }: { queries: Array<{ query: string }> }) => {
          const q = queries[0]?.query ?? "";
          if (q.includes("Men in Black")) {
            return [
              {
                id: "mov-mib3",
                channel: "ZDFneo",
                topic: "Spielfilme",
                title: "Men in Black 3",
                description: "",
                duration: 6085,
                size: 2_000_000_000,
                broadcastAt: Math.floor(now.getTime() / 1000),
                catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
                urlVideo: "https://cdn.example/zdf/mib3.mp4",
                urlVideoLow: "",
                urlVideoHd: "",
                urlSubtitle: "",
                urlWebsite: "https://www.zdf.de/filme/men-in-black-3-movie-100",
                isNew: false,
              },
              {
                id: "mov-swr-clip",
                channel: "SWR",
                topic: "Landesschau Baden-Württemberg",
                title: "Die Black Forest Unit hilft Menschen in Not",
                description: "",
                duration: 554,
                size: 100_000_000,
                broadcastAt: Math.floor(now.getTime() / 1000),
                catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
                urlVideo: "https://cdn.example/swr/black-forest.mp4",
                urlVideoLow: "",
                urlVideoHd: "",
                urlSubtitle: "",
                urlWebsite: "https://www.ardmediathek.de/video/swr-clip",
                isNew: false,
              },
            ];
          }
          if (q.includes("Der Klassiker")) {
            return [
              {
                id: "mov-remake",
                channel: "ZDF",
                topic: "Spielfilme",
                title: "Der Klassiker (2023)",
                description: "",
                duration: 5700,
                size: 1_800_000_000,
                broadcastAt: Math.floor(now.getTime() / 1000),
                catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
                urlVideo: "https://cdn.example/zdf/klassiker-2023.mp4",
                urlVideoLow: "",
                urlVideoHd: "",
                urlSubtitle: "",
                urlWebsite: "https://www.zdf.de/filme/klassiker-2023",
                isNew: false,
              },
            ];
          }
          if (q.includes("Der Laufzeitfall")) {
            return [
              {
                id: "mov-short",
                channel: "ARD",
                topic: "Spielfilme",
                title: "Der Laufzeitfall",
                description: "",
                duration: 2700,
                size: 900_000_000,
                broadcastAt: Math.floor(now.getTime() / 1000),
                catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
                urlVideo: "https://cdn.example/ard/laufzeitfall.mp4",
                urlVideoLow: "",
                urlVideoHd: "",
                urlSubtitle: "",
                urlWebsite: "https://www.ardmediathek.de/video/laufzeitfall",
                isNew: false,
              },
            ];
          }
          if (q.includes("Ohne Laufzeit")) {
            return [
              {
                id: "mov-no-rt",
                channel: "ARD",
                topic: "Spielfilme",
                title: "Ohne Laufzeit",
                description: "",
                duration: 5400,
                size: 1_500_000_000,
                broadcastAt: Math.floor(now.getTime() / 1000),
                catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
                urlVideo: "https://cdn.example/ard/ohne-laufzeit.mp4",
                urlVideoLow: "",
                urlVideoHd: "",
                urlSubtitle: "",
                urlWebsite: "https://www.ardmediathek.de/video/ohne-laufzeit",
                isNew: false,
              },
            ];
          }
          if (q.includes("Gesperrter Film")) {
            return [
              {
                id: "mov-unavail",
                channel: "ARD",
                topic: "Spielfilme",
                title: "Gesperrter Film",
                description: "",
                duration: 5400,
                size: 1_500_000_000,
                broadcastAt: Math.floor(now.getTime() / 1000),
                catalogueUpdatedAt: Math.floor(now.getTime() / 1000),
                urlVideo: "https://cdn.example/ard/gesperrt.mp4",
                urlVideoLow: "",
                urlVideoHd: "",
                urlSubtitle: "",
                urlWebsite: "https://www.ardmediathek.de/video/gesperrt",
                isNew: false,
              },
            ];
          }
          return fakeStore.search({ queries });
        },
      };

      const movieAvailAll = await computeInventoryAvailability({
        store: movieParityStore,
        type: "movies",
        availability: "all",
        now,
      });
      expect(movieAvailAll.movies.find((m) => m.tmdbId === 555)).toMatchObject({
        status: "available",
        earliestAvailableUntil: inTwentyDays.toISOString(),
      });
      expect(movieAvailAll.movies.find((m) => m.tmdbId === 607)).toMatchObject({
        status: "not_found",
        sources: [],
        earliestAvailableUntil: null,
      });
      expect(movieAvailAll.movies.find((m) => m.tmdbId === 7001)).toMatchObject({
        status: "match_blocked",
        blockReason: "year_conflict",
        sources: [],
        earliestAvailableUntil: null,
      });
      expect(movieAvailAll.movies.find((m) => m.tmdbId === 7002)).toMatchObject({
        status: "match_blocked",
        blockReason: "runtime_mismatch",
        sources: [],
        earliestAvailableUntil: null,
      });
      expect(movieAvailAll.movies.find((m) => m.tmdbId === 7003)).toMatchObject({
        status: "match_blocked",
        blockReason: "runtime_missing",
        sources: [],
        earliestAvailableUntil: null,
      });
      expect(movieAvailAll.movies.find((m) => m.tmdbId === 7004)).toMatchObject({
        status: "not_found",
        sources: [],
        earliestAvailableUntil: null,
      });
      expect(movieAvailAll.summary.availableMovieCount).toBe(1);
      expect(movieAvailAll.summary.matchBlockedMovieCount).toBe(3);
      expect(movieAvailAll.summary.matchBlockedCount).toBe(3);
      expect(movieAvailAll.summary.expiringSoonCount).toBe(0);

      const movieBlockedOnly = await computeInventoryAvailability({
        store: movieParityStore,
        type: "movies",
        availability: "match_blocked",
        now,
      });
      expect(movieBlockedOnly.movies.map((m) => m.tmdbId).sort((a, b) => a - b)).toEqual([
        7001, 7002, 7003,
      ]);

      // R2.4a: GET /api/inventory?mode=targets returns IDs & titles directly with 0 catalogue queries.
      const targetsRes = await getInventoryRoute(
        new NextRequest("http://localhost/api/inventory?mode=targets")
      );
      expect(targetsRes.status).toBe(200);
      const targetsBody = (await targetsRes.json()) as {
        mode: string;
        series: Array<{ tvdbId: number; title: string }>;
        movies: Array<{ tmdbId: number; title: string }>;
      };
      expect(targetsBody.mode).toBe("targets");
      expect(targetsBody.series.map((s) => s.tvdbId)).toContain(9001);
      expect(targetsBody.movies.map((m) => m.tmdbId)).toContain(555);
      expect(
        (await getInventoryRoute(new NextRequest("http://localhost/api/inventory?mode=invalid")))
          .status
      ).toBe(400);

      const movieAvailOnly = await computeInventoryAvailability({
        store: movieParityStore,
        type: "movies",
        availability: "available",
        now,
      });
      expect(movieAvailOnly.movies.map((m) => m.tmdbId)).toEqual([555]);

      const movieNotFoundOnly = await computeInventoryAvailability({
        store: movieParityStore,
        type: "movies",
        availability: "not_found",
        now,
      });
      expect(movieNotFoundOnly.movies.map((m) => m.tmdbId).sort((a, b) => a - b)).toEqual([
        607, 7004,
      ]);

      await prisma.arrMovie.deleteMany({
        where: { tmdbId: { in: [607, 7001, 7002, 7003, 7004] } },
      });

      // 6. Disabling Radarr clears stale snapshot AND resets both PayloadHash and LastSyncedAt
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      await prisma.config.update({
        where: { key: "integration.radarr.enabled" },
        data: { value: "false" },
      });
      clearSettingsCache();
      await syncArrInventory();
      expect(await prisma.arrMovie.count()).toBe(0);
      const {
        getInventoryCounts,
        clearSonarrSnapshot,
        SONARR_LAST_SYNCED_AT_KEY,
        SONARR_PAYLOAD_HASH_KEY,
        RADARR_LAST_SYNCED_AT_KEY,
        RADARR_PAYLOAD_HASH_KEY,
      } = await import("../../src/inventory/store");
      expect((await getInventoryCounts()).radarrLastSyncedAt).toBeNull();
      expect(
        await prisma.config.findUnique({ where: { key: RADARR_PAYLOAD_HASH_KEY } })
      ).toBeNull();
      expect(
        await prisma.config.findUnique({ where: { key: RADARR_LAST_SYNCED_AT_KEY } })
      ).toBeNull();

      // 7. P2.3: KISS Arr payload hash-skip, single-episode mutation detection, 0-row Radarr timestamp & reset
      const firstSeriesRow = await prisma.arrSeries.findUniqueOrThrow({ where: { tvdbId: 9001 } });
      await new Promise((resolve) => setTimeout(resolve, 15));
      // Re-sync with identical Sonarr payload -> row syncedAt stays untouched while LastSyncedAt advances.
      await syncArrInventory();
      const afterSkipSeriesRow = await prisma.arrSeries.findUniqueOrThrow({
        where: { tvdbId: 9001 },
      });
      expect(afterSkipSeriesRow.syncedAt.getTime()).toBe(firstSeriesRow.syncedAt.getTime());
      const countsAfterSkip = await getInventoryCounts();
      expect(countsAfterSkip.sonarrLastSyncedAt!.getTime()).toBeGreaterThan(
        firstSeriesRow.syncedAt.getTime()
      );

      // R2.4a: Per-series delta upsert writes ONLY the changed series while leaving unchanged rows untouched.
      const { replaceRadarrSnapshot } = await import("../../src/inventory/store");
      await replaceSonarrSnapshot(
        [
          {
            series: { sonarrId: 11, tvdbId: 9011, title: "Ändert Serie", monitored: true },
            episodes: [
              {
                sonarrId: 901101,
                seriesId: 11,
                seasonNumber: 1,
                episodeNumber: 1,
                title: "Folge Eins",
                aired: new Date("2026-01-10T19:15:00Z"),
                airedDay: "2026-01-10",
                expectedRuntimeSeconds: 45 * 60,
                monitored: true,
                hasFile: false,
              },
            ],
          },
          {
            series: { sonarrId: 12, tvdbId: 9012, title: "Unveränderte Serie", monitored: true },
            episodes: [
              {
                sonarrId: 901201,
                seriesId: 12,
                seasonNumber: 1,
                episodeNumber: 1,
                title: "Bleibt gleich",
                aired: new Date("2026-01-12T19:15:00Z"),
                airedDay: "2026-01-12",
                expectedRuntimeSeconds: 45 * 60,
                monitored: true,
                hasFile: false,
              },
            ],
          },
        ],
        new Date("2026-02-01T10:00:00Z"),
        { retainTvdbIds: [9001] }
      );
      const unchangedSeriesBefore = await prisma.arrSeries.findUniqueOrThrow({
        where: { tvdbId: 9012 },
      });
      const deltaSeries = await replaceSonarrSnapshot(
        [
          {
            series: { sonarrId: 11, tvdbId: 9011, title: "Ändert Serie", monitored: true },
            episodes: [
              {
                sonarrId: 901101,
                seriesId: 11,
                seasonNumber: 1,
                episodeNumber: 1,
                title: "Folge Eins",
                aired: new Date("2026-01-10T19:15:00Z"),
                airedDay: "2026-01-10",
                expectedRuntimeSeconds: 45 * 60,
                monitored: true,
                hasFile: true,
              },
            ],
          },
          {
            series: { sonarrId: 12, tvdbId: 9012, title: "Unveränderte Serie", monitored: true },
            episodes: [
              {
                sonarrId: 901201,
                seriesId: 12,
                seasonNumber: 1,
                episodeNumber: 1,
                title: "Bleibt gleich",
                aired: new Date("2026-01-12T19:15:00Z"),
                airedDay: "2026-01-12",
                expectedRuntimeSeconds: 45 * 60,
                monitored: true,
                hasFile: false,
              },
            ],
          },
        ],
        new Date("2026-02-01T11:00:00Z"),
        { retainTvdbIds: [9001] }
      );
      expect(deltaSeries).toEqual({ written: 1, deleted: 0, unchanged: 1 });
      const unchangedSeriesAfter = await prisma.arrSeries.findUniqueOrThrow({
        where: { tvdbId: 9012 },
      });
      expect(unchangedSeriesAfter.syncedAt.getTime()).toBe(
        unchangedSeriesBefore.syncedAt.getTime()
      );
      await prisma.arrSeries.deleteMany({ where: { tvdbId: { in: [9011, 9012] } } });

      // Per-movie delta upsert writes only the changed movie.
      await replaceRadarrSnapshot(
        [
          {
            radarrId: 201,
            tmdbId: 8001,
            imdbId: null,
            title: "Bleibt Film",
            originalTitle: "Bleibt Film",
            aliases: [],
            year: 2024,
            runtimeMinutes: 90,
            monitored: true,
            hasFile: false,
          },
          {
            radarrId: 202,
            tmdbId: 8002,
            imdbId: null,
            title: "Ändert Film",
            originalTitle: "Ändert Film",
            aliases: [],
            year: 2024,
            runtimeMinutes: 90,
            monitored: true,
            hasFile: false,
          },
        ],
        new Date("2026-02-01T10:00:00Z")
      );
      const unchangedMovieBefore = await prisma.arrMovie.findUniqueOrThrow({
        where: { tmdbId: 8001 },
      });
      const deltaMovies = await replaceRadarrSnapshot(
        [
          {
            radarrId: 201,
            tmdbId: 8001,
            imdbId: null,
            title: "Bleibt Film",
            originalTitle: "Bleibt Film",
            aliases: [],
            year: 2024,
            runtimeMinutes: 90,
            monitored: true,
            hasFile: false,
          },
          {
            radarrId: 202,
            tmdbId: 8002,
            imdbId: null,
            title: "Ändert Film",
            originalTitle: "Ändert Film",
            aliases: [],
            year: 2024,
            runtimeMinutes: 90,
            monitored: true,
            hasFile: true,
          },
        ],
        new Date("2026-02-01T11:00:00Z")
      );
      expect(deltaMovies).toEqual({ written: 1, deleted: 0, unchanged: 1 });
      expect(
        (await prisma.arrMovie.findUniqueOrThrow({ where: { tmdbId: 8001 } })).syncedAt.getTime()
      ).toBe(unchangedMovieBefore.syncedAt.getTime());
      await prisma.arrMovie.deleteMany({ where: { tmdbId: { in: [8001, 8002] } } });

      // R2.4b: Persist tags, quality/language profiles, scene/absolute numbers, cutoffUnmet & !isAvailable;
      // verify tagFilter, includeCutoffUnmet toggle (wanted snapshot, availability & Sonarr RSS) on SQLite & PG.
      await replaceSonarrSnapshot(
        [
          {
            series: {
              sonarrId: 30,
              tvdbId: 9030,
              title: "Tagged Upgrade Serie",
              monitored: true,
              tags: ["mediathek"],
              qualityProfileId: 5,
              languageProfileId: 2,
            },
            episodes: [
              {
                sonarrId: 903001,
                seriesId: 30,
                seasonNumber: 1,
                episodeNumber: 1,
                absoluteEpisodeNumber: 1,
                sceneSeasonNumber: 1,
                sceneEpisodeNumber: 2,
                sceneAbsoluteEpisodeNumber: 2,
                title: "Cutoff Folge",
                aired: new Date("2026-02-10T19:15:00Z"),
                airedDay: "2026-02-10",
                expectedRuntimeSeconds: 45 * 60,
                monitored: true,
                hasFile: true,
                cutoffUnmet: true,
                currentQuality: "WEBDL-720p",
                currentLanguages: ["English"],
              },
            ],
          },
          {
            series: {
              sonarrId: 31,
              tvdbId: 9031,
              title: "Untagged Serie",
              monitored: true,
              tags: ["other"],
            },
            episodes: [
              {
                sonarrId: 903101,
                seriesId: 31,
                seasonNumber: 1,
                episodeNumber: 1,
                title: "Fehlende Folge",
                aired: new Date("2026-02-11T19:15:00Z"),
                airedDay: "2026-02-11",
                expectedRuntimeSeconds: 45 * 60,
                monitored: true,
                hasFile: false,
              },
            ],
          },
        ],
        new Date("2026-02-15T10:00:00Z"),
        { retainTvdbIds: [9001] }
      );
      await replaceRadarrSnapshot(
        [
          {
            radarrId: 301,
            tmdbId: 8301,
            imdbId: "tt0008301",
            title: "Upgrade Film",
            originalTitle: "Upgrade Film",
            aliases: [],
            tags: ["mediathek"],
            qualityProfileId: 4,
            minimumAvailability: "released",
            isAvailable: true,
            year: 2024,
            runtimeMinutes: 95,
            monitored: true,
            hasFile: true,
            cutoffUnmet: true,
            currentQuality: "HDTV-720p",
            currentLanguages: ["English"],
          },
          {
            radarrId: 302,
            tmdbId: 8302,
            imdbId: "tt0008302",
            title: "Unveröffentlichter Film",
            originalTitle: "Unreleased Movie",
            aliases: [],
            tags: ["mediathek"],
            minimumAvailability: "released",
            isAvailable: false,
            year: 2028,
            runtimeMinutes: 100,
            monitored: true,
            hasFile: false,
          },
        ],
        new Date("2026-02-15T10:00:00Z")
      );

      // Verify scene/absolute numbering & cutoff metadata persisted verbatim on SQLite and PostgreSQL.
      const persistedEp = await prisma.arrEpisode.findUniqueOrThrow({
        where: { sonarrEpisodeId: 903001 },
      });
      expect(persistedEp).toMatchObject({
        absoluteEpisodeNumber: 1,
        sceneSeasonNumber: 1,
        sceneEpisodeNumber: 2,
        sceneAbsoluteEpisodeNumber: 2,
        cutoffUnmet: true,
        currentQuality: "WEBDL-720p",
      });

      // Default (includeCutoffUnmet = false): cutoffUnmet rows are excluded; tagFilter filters untagged series.
      expect(
        (await listWantedArrEpisodes({ includeCutoffUnmet: false, tagFilter: ["mediathek"] })).map(
          (e) => e.episode.sonarrEpisodeId
        )
      ).toEqual([]);
      expect(
        (await listWantedArrEpisodes({ includeCutoffUnmet: true, tagFilter: ["mediathek"] })).map(
          (e) => e.episode.sonarrEpisodeId
        )
      ).toEqual([903001]);
      expect(
        (
          await listArrMovieSnapshots({
            monitoredOnly: true,
            missingOnly: true,
            includeCutoffUnmet: false,
            excludeUnreleased: true,
            tagFilter: ["mediathek"],
          })
        ).map((m) => m.tmdbId)
      ).toEqual([]);
      expect(
        (
          await listArrMovieSnapshots({
            monitoredOnly: true,
            missingOnly: true,
            includeCutoffUnmet: true,
            excludeUnreleased: true,
            tagFilter: ["mediathek"],
          })
        ).map((m) => m.tmdbId)
      ).toEqual([8301]);

      // Verify computeInventoryAvailability honors includeCutoffUnmet & tagFilter and spares unreleased movies.
      await prisma.config.upsert({
        where: { key: "inventory.includeCutoffUnmet" },
        create: { key: "inventory.includeCutoffUnmet", value: "true" },
        update: { value: "true" },
      });
      await prisma.config.upsert({
        where: { key: "integration.sonarr.tagFilter" },
        create: { key: "integration.sonarr.tagFilter", value: "mediathek" },
        update: { value: "mediathek" },
      });
      await prisma.config.upsert({
        where: { key: "integration.radarr.tagFilter" },
        create: { key: "integration.radarr.tagFilter", value: "mediathek" },
        update: { value: "mediathek" },
      });
      clearSettingsCache();

      const searchedTerms: string[] = [];
      const cutoffStore: typeof fakeStore = {
        ...fakeStore,
        search: async ({ queries }: { queries: Array<{ query: string }> }) => {
          for (const q of queries) searchedTerms.push(q.query);
          return [];
        },
      };
      const cutoffAvail = await computeInventoryAvailability({ store: cutoffStore, now });
      expect(cutoffAvail.series.map((s) => s.tvdbId)).toEqual([9030]);
      expect(cutoffAvail.series[0]?.episodes[0]).toMatchObject({
        seasonNumber: 1,
        episodeNumber: 1,
        cutoffUnmet: true,
        currentQuality: "WEBDL-720p",
      });
      expect(cutoffAvail.movies.find((m) => m.tmdbId === 8301)).toMatchObject({
        cutoffUnmet: true,
        currentQuality: "HDTV-720p",
      });
      expect(cutoffAvail.movies.find((m) => m.tmdbId === 8302)).toMatchObject({
        isAvailable: false,
        status: "not_found",
      });
      // Unreleased Radarr movie never triggers catalogue lookups.
      expect(searchedTerms).not.toContain("Unveröffentlichter Film");

      // Verify Sonarr RSS snapshot matching excludes cutoffUnmet when false and includes it when true.
      const { matchSonarrInventorySnapshot } =
        await import("../../src/orchestration/sonarr-rss-inventory");
      const { listArrSeriesSnapshots } = await import("../../src/inventory/store");
      const { DEFAULT_LANGUAGE_POLICY } = await import("../../src/lib/language-policy");
      const { LRUCache } = await import("lru-cache");
      const rssSeries = await listArrSeriesSnapshots({
        monitoredOnly: true,
        includeEpisodes: true,
        tagFilter: ["mediathek"],
      });
      expect(rssSeries.map((s) => s.tvdbId)).toEqual([9030]);
      const rssWindowItem = {
        channel: "ARD",
        topic: "Tagged Upgrade Serie",
        title: "Cutoff Folge (S01/E01)",
        description: "",
        duration: 45 * 60,
        size: 1_000_000_000,
        filmlisteTimestamp: Math.floor(now.getTime() / 1000),
        url_website: "https://www.ardmediathek.de/video/upgrade/1",
        url_video: "https://cdn.example/ard/upgrade-s01e01.mp4",
        url_video_hd: "",
        url_video_low: "",
      };
      const rssWithoutCutoff = await matchSonarrInventorySnapshot({
        snapshotSeries: rssSeries,
        loadBase: async () => null,
        minimum: 300,
        tolerance: 10,
        languagePolicy: DEFAULT_LANGUAGE_POLICY,
        includeCutoffUnmet: false,
        rssWindowItems: [rssWindowItem],
        snapshotBackfillCursors: new LRUCache<string, number>({ max: 4 }),
      });
      expect(rssWithoutCutoff).toHaveLength(0);
      const rssWithCutoff = await matchSonarrInventorySnapshot({
        snapshotSeries: rssSeries,
        loadBase: async () => null,
        minimum: 300,
        tolerance: 10,
        languagePolicy: DEFAULT_LANGUAGE_POLICY,
        includeCutoffUnmet: true,
        rssWindowItems: [rssWindowItem],
        snapshotBackfillCursors: new LRUCache<string, number>({ max: 4 }),
      });
      expect(rssWithCutoff).toHaveLength(1);
      expect(rssWithCutoff[0]?.tvdbId).toBe(9030);

      await prisma.config.deleteMany({
        where: {
          key: {
            in: [
              "inventory.includeCutoffUnmet",
              "integration.sonarr.tagFilter",
              "integration.radarr.tagFilter",
            ],
          },
        },
      });
      clearSettingsCache();
      await prisma.arrSeries.deleteMany({ where: { tvdbId: { in: [9030, 9031] } } });
      await prisma.arrMovie.deleteMany({ where: { tmdbId: { in: [8301, 8302] } } });

      sonarrEpisodes[0] = { ...sonarrEpisodes[0], hasFile: true };
      await syncArrInventory();
      const updatedEp = await prisma.arrEpisode.findUniqueOrThrow({
        where: { sonarrEpisodeId: sonarrEpisodes[0].id },
      });
      expect(updatedEp.hasFile).toBe(true);
      const afterMutationRow = await prisma.arrSeries.findUniqueOrThrow({
        where: { tvdbId: 9001 },
      });
      expect(afterMutationRow.syncedAt.getTime()).toBeGreaterThan(
        firstSeriesRow.syncedAt.getTime()
      );

      // 0-row Radarr library still records radarrLastSyncedAt via Config.
      await prisma.config.update({
        where: { key: "integration.radarr.enabled" },
        data: { value: "true" },
      });
      clearSettingsCache();
      radarrMovies = [];
      await syncArrInventory();
      expect(await prisma.arrMovie.count()).toBe(0);
      expect((await getInventoryCounts()).radarrLastSyncedAt).not.toBeNull();

      // clearSonarrSnapshot removes both PayloadHash and LastSyncedAt.
      await clearSonarrSnapshot();
      expect((await getInventoryCounts()).sonarrLastSyncedAt).toBeNull();
      expect(
        await prisma.config.findUnique({ where: { key: SONARR_PAYLOAD_HASH_KEY } })
      ).toBeNull();
      expect(
        await prisma.config.findUnique({ where: { key: SONARR_LAST_SYNCED_AT_KEY } })
      ).toBeNull();

      // 8. P2.3: Dual-backend cache expiry sweep (SQLite-FK-safe TvdbEpisode before TvdbSeries!)
      const { pruneExpiredDatabaseCaches } = await import("../../src/lib/cache");
      const sweepNow = new Date();
      const pastExpiry = new Date(sweepNow.getTime() - 60_000);
      const futureExpiry = new Date(sweepNow.getTime() + 3_600_000);

      await prisma.tvdbEpisode.deleteMany();
      await prisma.tvdbSeries.deleteMany();
      await prisma.tmdbMovie.deleteMany();
      await prisma.enqueueIntent.deleteMany();
      await prisma.sourceEnrichment.deleteMany();

      await prisma.tvdbSeries.create({
        data: {
          id: 99001,
          name: "Expired Show",
          expiresAt: pastExpiry,
          episodes: {
            create: [{ seasonNumber: 1, episodeNumber: 1, name: "Expired Ep" }],
          },
        },
      });
      await prisma.tvdbSeries.create({
        data: {
          id: 99002,
          name: "Active Show",
          expiresAt: futureExpiry,
          episodes: {
            create: [{ seasonNumber: 1, episodeNumber: 1, name: "Active Ep" }],
          },
        },
      });
      await prisma.tmdbMovie.createMany({
        data: [
          {
            tmdbId: 88001,
            title: "Expired Film",
            germanTitle: "Abgelaufener Film",
            expiresAt: pastExpiry,
          },
          {
            tmdbId: 88002,
            title: "Active Film",
            germanTitle: "Aktiver Film",
            expiresAt: futureExpiry,
          },
        ],
      });
      await prisma.enqueueIntent.createMany({
        data: [
          {
            id: "intent-expired",
            payloadHash: "h1",
            downloadId: "d1",
            expiresAt: pastExpiry,
          },
          {
            id: "intent-active",
            payloadHash: "h2",
            downloadId: "d2",
            expiresAt: futureExpiry,
          },
        ],
      });
      await prisma.sourceEnrichment.createMany({
        data: [
          {
            urlHash: "p23-expired-enrich",
            sourceModule: "ard",
            audioLanguage: "de",
            width: 1920,
            height: 1080,
            status: "ok",
            expiresAt: pastExpiry,
          },
          {
            urlHash: "p23-active-enrich",
            sourceModule: "ard",
            audioLanguage: "de",
            width: 1920,
            height: 1080,
            status: "ok",
            expiresAt: futureExpiry,
          },
        ],
      });

      await prisma.topicCategory.createMany({
        data: [
          { topic: "P23ExpiredTopic", category: "unknown", expiresAt: pastExpiry },
          { topic: "P23ActiveTopic", category: "tv", expiresAt: futureExpiry },
          { topic: "P23LegacyNullExpiryTopic", category: "movie", expiresAt: null },
        ],
      });

      // Read-only maintenance mode performs 0 deletes.
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
      expect(await pruneExpiredDatabaseCaches(sweepNow)).toEqual({
        skipped: true,
        sourceEnrichments: 0,
        tvdbEpisodes: 0,
        tvdbSeries: 0,
        tmdbMovies: 0,
        enqueueIntents: 0,
        topicCategories: 0,
      });
      expect(await prisma.tvdbSeries.count()).toBe(2);

      // Write mode deletes every expired row (including TopicCategory) with 0 orphaned TvdbEpisodes on SQLite.
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
      expect(await pruneExpiredDatabaseCaches(sweepNow)).toEqual({
        skipped: false,
        sourceEnrichments: 1,
        tvdbEpisodes: 1,
        tvdbSeries: 1,
        tmdbMovies: 1,
        enqueueIntents: 1,
        topicCategories: 1,
      });
      expect(
        (await prisma.topicCategory.findMany({ select: { topic: true } }))
          .map((row) => row.topic)
          .sort()
      ).toEqual(["P23ActiveTopic", "P23LegacyNullExpiryTopic"]);
      expect(await prisma.tvdbSeries.findMany({ select: { id: true } })).toEqual([{ id: 99002 }]);
      expect(await prisma.tvdbEpisode.findMany({ select: { seriesId: true } })).toEqual([
        { seriesId: 99002 },
      ]);
      expect(await prisma.tmdbMovie.findMany({ select: { tmdbId: true } })).toEqual([
        { tmdbId: 88002 },
      ]);
      expect(await prisma.enqueueIntent.findMany({ select: { id: true } })).toEqual([
        { id: "intent-active" },
      ]);
      expect(await prisma.sourceEnrichment.findMany({ select: { urlHash: true } })).toEqual([
        { urlHash: "p23-active-enrich" },
      ]);
    } finally {
      if (pg) {
        await prisma.generatedRuleset.deleteMany();
        await prisma.sourceEnrichment.deleteMany();
        await prisma.enqueueIntent.deleteMany();
        await prisma.tvdbEpisode.deleteMany();
        await prisma.tvdbSeries.deleteMany();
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
