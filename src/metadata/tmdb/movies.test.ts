import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMetadataCaches } from "@/lib/cache";
import { HttpRequestBudget } from "@/lib/fetch-retry";

let configuredTmdbKey: string | null = "eyJsynthetic-movie-token";

vi.mock("@/lib/settings", () => ({
  getSetting: async () => null,
  getCredentialSetting: async (key: string) => (key === "api.tmdb.key" ? configuredTmdbKey : null),
}));

import { getMovieInfoByImdbId, getMovieInfoByTmdbId } from "./movies";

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
        if (url.pathname === "/3/movie/550" && url.search === "?language=de-DE") {
          return Response.json({
            id: 550,
            imdb_id: "tt0137523",
            title: "Fight Club (DE)",
            original_title: "Fight Club",
            runtime: 139,
            release_date: "1999-10-15",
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
      runtime: 139,
      releaseDate: "1999-10-15",
    });
    // Second call hits in-memory cache without additional HTTP requests
    expect(await getMovieInfoByTmdbId(550)).toEqual(first);
    expect(requested).toEqual(["/3/movie/550", "/3/movie/550?language=de-DE"]);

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
});
