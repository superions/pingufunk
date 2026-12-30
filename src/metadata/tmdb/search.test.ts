import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { ProgrammeIdentityConflictError } from "./client";

let configuredTmdbKey: string | null = "eyJsynthetic-search-token";

vi.mock("@/lib/settings", () => ({
  getSetting: async () => null,
  getCredentialSetting: async (key: string) => (key === "api.tmdb.key" ? configuredTmdbKey : null),
}));

import { findProgrammeIdentity, lookupMultiCategory, searchMulti } from "./search";

const normalizeTitleKey = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9äöüß]+/gi, " ")
    .trim();

beforeEach(() => {
  configuredTmdbKey = "eyJsynthetic-search-token";
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("TMDB multi-search & programme identity resolution (P3.6)", () => {
  it("searchMulti and lookupMultiCategory validate responses with Zod, distinguish miss vs error vs unconfigured, and skip person results", async () => {
    const fetchSpy = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input));
      const q = url.searchParams.get("query");
      if (q === "Tatort") {
        return Response.json({
          results: [
            { id: 10, media_type: "person", name: "Actor" },
            { id: 42, media_type: "tv", name: "Tatort" },
          ],
        });
      }
      if (q === "Nobody") {
        return Response.json({ results: [{ id: 10, media_type: "person", name: "Actor" }] });
      }
      if (q === "Malformed") {
        return Response.json({ results: [{ id: "not-a-number", media_type: "tv" }] });
      }
      return new Response("Bad Gateway", { status: 502 });
    });
    vi.stubGlobal("fetch", fetchSpy);

    expect(await searchMulti("Tatort")).toEqual({ mediaType: "tv", tmdbId: 42 });
    expect(await lookupMultiCategory("Tatort")).toEqual({
      status: "hit",
      mediaType: "tv",
      tmdbId: 42,
    });
    expect(await lookupMultiCategory("Nobody")).toEqual({
      status: "miss",
      mediaType: "unknown",
      tmdbId: null,
    });
    expect(await lookupMultiCategory("Malformed")).toEqual({
      status: "error",
      mediaType: "unknown",
      tmdbId: null,
    });
    expect(await lookupMultiCategory("Broken")).toEqual({
      status: "error",
      mediaType: "unknown",
      tmdbId: null,
    });
    expect(await searchMulti("Broken")).toEqual({ mediaType: "unknown", tmdbId: null });
    expect(await searchMulti("")).toEqual({ mediaType: "unknown", tmdbId: null });

    configuredTmdbKey = null;
    expect(await lookupMultiCategory("Tatort")).toEqual({
      status: "unconfigured",
      mediaType: "unknown",
      tmdbId: null,
    });
    expect(await searchMulti("Tatort")).toEqual({ mediaType: "unknown", tmdbId: null });
  });

  it("findProgrammeIdentity resolves unique alias/year movie matches and marks truncated or ambiguous searches ambiguous", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        const q = url.searchParams.get("query");
        if (q === "Truncated") {
          return Response.json({
            total_pages: 2,
            results: [{ id: 100, title: "Truncated", release_date: "2024-01-01" }],
          });
        }
        if (q === "Der Klassiker") {
          return Response.json({
            total_pages: 1,
            results: [
              { id: 201, title: "Der Klassiker!", release_date: "2021-03-10" },
              { id: 202, title: "Der Klassiker", release_date: "2024-09-12" },
            ],
          });
        }
        if (q === "UnknownYear") {
          return Response.json({
            total_pages: 1,
            results: [
              { id: 301, title: "UnknownYear", release_date: "2024-05-01" },
              { id: 302, title: "UnknownYear", release_date: "" },
            ],
          });
        }
        throw new Error(`Unexpected TMDB request: ${url.href}`);
      })
    );

    const budget = new HttpRequestBudget(10, 5_000);
    // Truncated multi-page search cannot prove uniqueness
    expect(
      await findProgrammeIdentity("Truncated", "movie", 2024, budget, normalizeTitleKey)
    ).toEqual({ available: true, ambiguous: true, targetId: null });

    // Alias punctuation normalization + year disambiguation picks unique ID
    expect(
      await findProgrammeIdentity("Der Klassiker", "movie", 2024, budget, normalizeTitleKey)
    ).toEqual({ available: true, ambiguous: false, targetId: 202 });

    // Without year, two matching movies are ambiguous
    expect(
      await findProgrammeIdentity("Der Klassiker", "movie", null, budget, normalizeTitleKey)
    ).toEqual({ available: true, ambiguous: true, targetId: null });

    // Candidate with missing release_date makes year-filtered lookup ambiguous
    expect(
      await findProgrammeIdentity("UnknownYear", "movie", 2024, budget, normalizeTitleKey)
    ).toEqual({ available: true, ambiguous: true, targetId: null });

    // Missing API key reports unavailable without touching network
    configuredTmdbKey = null;
    expect(
      await findProgrammeIdentity("Der Klassiker", "movie", 2024, budget, normalizeTitleKey)
    ).toEqual({ available: false, ambiguous: false, targetId: null });
  });

  it("findProgrammeIdentity verifies TVDB reverse-binding for series and throws ProgrammeIdentityConflictError on conflict", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/3/search/tv" && url.searchParams.get("query") === "ValidSeries") {
          return Response.json({
            total_pages: 1,
            results: [{ id: 500, name: "ValidSeries", first_air_date: "2022-04-01" }],
          });
        }
        if (url.pathname === "/3/tv/500/external_ids") {
          return Response.json({ id: 500, tvdb_id: 90500 });
        }
        if (url.pathname === "/3/find/90500") {
          return Response.json({ tv_results: [{ id: 500 }] });
        }

        if (url.pathname === "/3/search/tv" && url.searchParams.get("query") === "ConflictSeries") {
          return Response.json({
            total_pages: 1,
            results: [{ id: 600, name: "ConflictSeries", first_air_date: "2022-04-01" }],
          });
        }
        if (url.pathname === "/3/tv/600/external_ids") {
          return Response.json({ id: 600, tvdb_id: 90600 });
        }
        if (url.pathname === "/3/find/90600") {
          // Reverse lookup points to a different TMDB series -> fail-closed conflict!
          return Response.json({ tv_results: [{ id: 999 }] });
        }
        throw new Error(`Unexpected TMDB request: ${url.href}`);
      })
    );

    const budget = new HttpRequestBudget(12, 5_000);
    expect(
      await findProgrammeIdentity("ValidSeries", "series", 2022, budget, normalizeTitleKey)
    ).toEqual({ available: true, ambiguous: false, targetId: 90500 });

    await expect(
      findProgrammeIdentity("ConflictSeries", "series", 2022, budget, normalizeTitleKey)
    ).rejects.toBeInstanceOf(ProgrammeIdentityConflictError);
  });
});
