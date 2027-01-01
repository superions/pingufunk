import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMetadataCaches } from "@/lib/cache";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { logger } from "@/lib/logger";

let configuredTmdbKey: string | null = "eyJsynthetic-movie-token";

const prismaMocks = vi.hoisted(() => ({
  tmdbMovie: {
    findUnique: vi.fn(async () => null),
    findFirst: vi.fn(async () => null),
    upsert: vi.fn(async () => ({})),
  },
  arrMovie: {
    findUnique: vi.fn(async () => null),
    findFirst: vi.fn(async () => null),
    count: vi.fn(async () => 0),
  },
  download: {
    findMany: vi.fn(async () => []),
  },
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMocks,
}));

vi.mock("@/lib/settings", () => ({
  getSetting: async () => null,
  getCredentialSetting: async (key: string) => (key === "api.tmdb.key" ? configuredTmdbKey : null),
}));

import { getMovieInfoByImdbId, getMovieInfoByTmdbId } from "./movies";
import { resolveMovie } from "@/metadata/movies";
import { getLiveArrMetadataFallback, registerLiveArrMetadataFallback } from "@/metadata/arr-bridge";
import { getAvailableCategories } from "@/lib/download-paths";

beforeEach(() => {
  configuredTmdbKey = "eyJsynthetic-movie-token";
  clearMetadataCaches();
});

afterEach(() => {
  clearMetadataCaches();
  vi.unstubAllGlobals();
});

describe("TMDB movie lookups (P3.6)", () => {
  it("rejects missing or non-Bearer legacy v3 keys without making HTTP requests", async () => {
    const fetchSpy = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetchSpy);

    configuredTmdbKey = null;
    expect(await getMovieInfoByTmdbId(550)).toBeNull();
    expect(await getMovieInfoByImdbId("tt0137523")).toBeNull();

    configuredTmdbKey = "legacy-v3-api-key";
    expect(await getMovieInfoByTmdbId(550)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fetches details + de-DE localization, caches hits, and caches 404 misses", async () => {
    const requested: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const url = new URL(String(input));
        requested.push(`${url.pathname}${url.search}`);
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(
          "Bearer eyJsynthetic-movie-token"
        );
        if (url.pathname === "/3/movie/550" && !url.search) {
          return Response.json({
            id: 550,
            imdb_id: "tt0137523",
            title: "Fight Club",
            original_title: "Fight Club",
            runtime: 139,
            release_date: "1999-10-15",
          });
        }
        if (
          url.pathname === "/3/movie/550" &&
          url.search === "?language=de-DE&append_to_response=alternative_titles"
        ) {
          return Response.json({
            id: 550,
            imdb_id: "tt0137523",
            title: "Fight Club (DE)",
            original_title: "Fight Club",
            runtime: 139,
            release_date: "1999-10-15",
            alternative_titles: {
              titles: [
                { iso_3166_1: "DE", title: "Fight Club - Der Club" },
                { iso_3166_1: "AT", title: "Fight Club - Der Club" }, // duplicate ignored
                { iso_3166_1: "CH", title: "Fight Club Schweiz" },
                { iso_3166_1: "US", title: "Fight Club US Alias" }, // non-DACH ignored
              ],
            },
          });
        }
        if (url.pathname === "/3/movie/999999") {
          return new Response("Not Found", { status: 404 });
        }
        throw new Error(`Unexpected TMDB request: ${url.href}`);
      })
    );

    const first = await getMovieInfoByTmdbId(550);
    expect(first).toEqual({
      tmdbId: 550,
      imdbId: "tt0137523",
      title: "Fight Club",
      germanTitle: "Fight Club (DE)",
      aliases: ["Fight Club - Der Club", "Fight Club Schweiz"],
      runtime: 139,
      releaseDate: "1999-10-15",
    });
    // Second call hits in-memory cache without additional HTTP requests
    expect(await getMovieInfoByTmdbId(550)).toEqual(first);
    expect(requested).toEqual([
      "/3/movie/550",
      "/3/movie/550?language=de-DE&append_to_response=alternative_titles",
    ]);

    // 404 caches a negative miss so repeated queries do not hammer TMDB
    expect(await getMovieInfoByTmdbId(999999)).toBeNull();
    expect(await getMovieInfoByTmdbId(999999)).toBeNull();
    expect(requested.filter((p) => p.includes("999999"))).toHaveLength(1);
  });

  it("fails closed when German localization disagrees on release_date or imdb_id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (!url.search) {
          return Response.json({
            id: 600,
            imdb_id: "tt0000600",
            title: "Original",
            original_title: "Original",
            runtime: 95,
            release_date: "2020-01-01",
          });
        }
        return Response.json({
          id: 600,
          imdb_id: "tt0000600",
          title: "Tampered",
          original_title: "Original",
          runtime: 95,
          release_date: "2021-01-01",
        });
      })
    );

    const budget = new HttpRequestBudget(6, 5_000);
    await expect(getMovieInfoByTmdbId(600, budget)).rejects.toThrow();
    expect(await getMovieInfoByTmdbId(600)).toBeNull();
  });

  it("resolves unique IMDB /find match and rejects ambiguous or mismatched reverse imdb_id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/3/find/tt1111111") {
          return Response.json({ movie_results: [{ id: 701 }] });
        }
        if (url.pathname === "/3/movie/701") {
          return Response.json({
            id: 701,
            imdb_id: "tt1111111",
            title: "Der Film",
            original_title: "The Film",
            runtime: 102,
            release_date: "2024-05-01",
          });
        }
        if (url.pathname === "/3/find/tt2222222") {
          return Response.json({ movie_results: [{ id: 702 }, { id: 703 }] });
        }
        if (url.pathname === "/3/find/tt3333333") {
          return Response.json({ movie_results: [] });
        }
        throw new Error(`Unexpected TMDB request: ${url.href}`);
      })
    );

    const movie = await getMovieInfoByImdbId("tt1111111");
    expect(movie).toMatchObject({ tmdbId: 701, imdbId: "tt1111111", germanTitle: "Der Film" });

    // Ambiguous >1 match fails closed
    const budget = new HttpRequestBudget(6, 5_000);
    await expect(getMovieInfoByImdbId("tt2222222", budget)).rejects.toThrow();

    // Empty /find result returns null cleanly
    expect(await getMovieInfoByImdbId("tt3333333")).toBeNull();
  });

  it("logs warn on DB resilience fallbacks and propagates DB errors in hasArrMovieSnapshot (P4.2)", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      // 1. readPersistentTmdbMovie degrades cleanly to TMDB API and emits logger.warn
      prismaMocks.tmdbMovie.findUnique.mockRejectedValueOnce(new Error("DB pool exhausted"));
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof globalThis.fetch>(async () =>
          Response.json({
            id: 808,
            imdb_id: "tt0000808",
            title: "Resilient Film",
            original_title: "Resilient Film",
            runtime: 90,
            release_date: "2024-01-01",
          })
        )
      );
      const resolved = await resolveMovie({ tmdbId: 808 });
      expect(resolved?.tmdbId).toBe(808);
      expect(warnSpy).toHaveBeenCalledWith(
        "Metadata",
        "Failed to read persistent TmdbMovie cache",
        expect.objectContaining({ message: "DB pool exhausted" })
      );

      // 2. hasArrMovieSnapshot propagates DB error instead of misreading it as cold start
      prismaMocks.tmdbMovie.findUnique.mockResolvedValueOnce(null);
      prismaMocks.arrMovie.count.mockRejectedValueOnce(new Error("PG connection dropped"));
      registerLiveArrMetadataFallback({
        getLiveSeries: async () => null,
        findLiveSeriesTvdbId: async () => null,
        getLiveMovie: async () => {
          throw new Error("Radarr temporarily unreachable");
        },
      });
      await expect(resolveMovie({ tmdbId: 809 }, new HttpRequestBudget(4, 5_000))).rejects.toThrow(
        "PG connection dropped"
      );

      // 3. getAvailableCategories degrades to standard categories and emits logger.warn
      prismaMocks.download.findMany.mockRejectedValueOnce(new Error("download table locked"));
      const cats = await getAvailableCategories();
      expect(cats).toContain("sonarr");
      expect(cats).toContain("radarr");
      expect(warnSpy).toHaveBeenCalledWith(
        "Downloads",
        "Failed to read distinct download categories; falling back to defaults",
        expect.objectContaining({ message: "download table locked" })
      );
    } finally {
      registerLiveArrMetadataFallback({
        getLiveSeries: async () => null,
        findLiveSeriesTvdbId: async () => null,
        getLiveMovie: async () => null,
      });
      warnSpy.mockRestore();
    }
  });

  it("supplements English Radarr movie snapshots with German TMDB title & DACH aliases while preserving offline continuity", async () => {
    prismaMocks.arrMovie.findUnique.mockResolvedValueOnce({
      tmdbId: 155,
      radarrId: 1,
      imdbId: "tt0468569",
      title: "The Dark Knight",
      originalTitle: "The Dark Knight",
      year: 2008,
      runtimeMinutes: 152,
      monitored: true,
      hasFile: false,
      syncedAt: new Date(),
    } as never);
    prismaMocks.tmdbMovie.findUnique.mockResolvedValueOnce(null);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.search.includes("language=de-DE")) {
          return Response.json({
            id: 155,
            imdb_id: "tt0468569",
            title: "The Dark Knight - Der dunkle Ritter",
            original_title: "The Dark Knight",
            runtime: 152,
            release_date: "2008-07-18",
            alternative_titles: {
              titles: [{ iso_3166_1: "DE", title: "Batman - The Dark Knight" }],
            },
          });
        }
        return Response.json({
          id: 155,
          imdb_id: "tt0468569",
          title: "The Dark Knight",
          original_title: "The Dark Knight",
          runtime: 152,
          release_date: "2008-07-18",
        });
      })
    );

    const enriched = await resolveMovie({ tmdbId: 155 }, new HttpRequestBudget(6, 5_000));
    expect(enriched).toMatchObject({
      tmdbId: 155,
      title: "The Dark Knight",
      germanTitle: "The Dark Knight - Der dunkle Ritter",
      aliases: ["Batman - The Dark Knight"],
    });

    // Offline continuity: TMDB 503 never breaks an existing ArrMovie snapshot
    clearMetadataCaches();
    prismaMocks.arrMovie.findUnique.mockResolvedValueOnce({
      tmdbId: 156,
      radarrId: 2,
      imdbId: "tt0000156",
      title: "Offline Film",
      originalTitle: "Offline Film",
      year: 2020,
      runtimeMinutes: 100,
      monitored: true,
      hasFile: false,
      syncedAt: new Date(),
    } as never);
    prismaMocks.tmdbMovie.findUnique.mockResolvedValueOnce(null);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => new Response("Unavailable", { status: 503 }))
    );
    const offline = await resolveMovie({ tmdbId: 156 }, new HttpRequestBudget(4, 5_000));
    expect(offline).toMatchObject({ tmdbId: 156, germanTitle: "Offline Film" });

    // Tight caller budget (remainingAttempts < 4 or <4s reserve) skips live TMDB without draining attempts
    clearMetadataCaches();
    prismaMocks.arrMovie.findUnique.mockResolvedValueOnce({
      tmdbId: 157,
      radarrId: 3,
      imdbId: "tt0000157",
      title: "Tight Budget Film",
      originalTitle: "Tight Budget Film",
      year: 2020,
      runtimeMinutes: 100,
      monitored: true,
      hasFile: false,
      syncedAt: new Date(),
    } as never);
    prismaMocks.tmdbMovie.findUnique.mockResolvedValueOnce(null);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const callerBudget = new HttpRequestBudget(3, 5_000);
    const tight = await resolveMovie({ tmdbId: 157 }, callerBudget);
    expect(tight).toMatchObject({ tmdbId: 157, germanTitle: "Tight Budget Film" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(callerBudget.remainingAttempts).toBe(3);

    // Live-Radarr fallback + transient TMDB 503 must NOT poison TmdbMovie DB cache,
    // and successful TMDB localization must debit the parent HttpRequestBudget.
    clearMetadataCaches();
    prismaMocks.arrMovie.findUnique.mockResolvedValue(null);
    prismaMocks.tmdbMovie.findUnique.mockResolvedValue(null);
    prismaMocks.tmdbMovie.upsert.mockClear();
    let tmdb503 = true;
    const prevFallback = getLiveArrMetadataFallback();
    registerLiveArrMetadataFallback({
      getLiveSeries: async () => null,
      findLiveSeriesTvdbId: async () => null,
      getLiveMovie: async (tmdbId) =>
        tmdbId === 158
          ? {
              tmdbId: 158,
              imdbId: "tt0000158",
              title: "English Live Radarr",
              germanTitle: "English Live Radarr",
              aliases: [],
              productionYear: 2023,
              runtime: 105,
              releaseDate: null,
            }
          : null,
    });
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof globalThis.fetch>(async (input) => {
          if (tmdb503) return new Response("Service Unavailable", { status: 503 });
          const url = new URL(String(input));
          if (url.search.includes("language=de-DE")) {
            return Response.json({
              id: 158,
              imdb_id: "tt0000158",
              title: "Deutscher Live Film",
              original_title: "English Live Radarr",
              runtime: 105,
              release_date: "2023-05-01",
              alternative_titles: { titles: [] },
            });
          }
          return Response.json({
            id: 158,
            imdb_id: "tt0000158",
            title: "English Live Radarr",
            original_title: "English Live Radarr",
            runtime: 105,
            release_date: "2023-05-01",
          });
        })
      );

      const transientBudget = new HttpRequestBudget(8, 10_000);
      const liveTransient = await resolveMovie({ tmdbId: 158 }, transientBudget);
      expect(liveTransient?.germanTitle).toBe("English Live Radarr");
      expect(prismaMocks.tmdbMovie.upsert).not.toHaveBeenCalled();
      expect(transientBudget.remainingAttempts).toBeLessThan(8);

      tmdb503 = false;
      const recoveryBudget = new HttpRequestBudget(8, 10_000);
      const liveRecovered = await resolveMovie({ tmdbId: 158 }, recoveryBudget);
      expect(liveRecovered?.germanTitle).toBe("Deutscher Live Film");
      expect(prismaMocks.tmdbMovie.upsert).toHaveBeenCalledTimes(1);
      expect(recoveryBudget.remainingAttempts).toBeLessThan(8);
    } finally {
      registerLiveArrMetadataFallback(prevFallback);
    }
  });
});
