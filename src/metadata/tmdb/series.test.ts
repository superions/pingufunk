import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMetadataCaches } from "@/lib/cache";
import { HttpRequestBudget } from "@/lib/fetch-retry";

let configuredTmdbKey: string | null = "eyJsynthetic-read-access-token";

vi.mock("@/lib/settings", () => ({
  getSetting: async () => null,
  getCredentialSetting: async (key: string) => (key === "api.tmdb.key" ? configuredTmdbKey : null),
}));

import { getShowInfoByTvdbId } from "./series";

beforeEach(() => {
  configuredTmdbKey = "eyJsynthetic-read-access-token";
  clearMetadataCaches();
});

afterEach(() => {
  clearMetadataCaches();
  vi.unstubAllGlobals();
});

describe("TMDB series lookup (S2.2)", () => {
  it("extracts DACH alternative_titles, marks German episode language and uses knownTmdbId directly when external_ids.tvdb_id matches", async () => {
    const requestedPaths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const url = new URL(String(input));
        requestedPaths.push(`${url.pathname}${url.search}`);
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(
          "Bearer eyJsynthetic-read-access-token"
        );
        if (url.pathname === "/3/tv/33804") {
          return Response.json({
            id: 33804,
            name: "Maria Wern",
            original_name: "Maria Wern",
            seasons: [{ season_number: 0 }, { season_number: 10 }],
            external_ids: { tvdb_id: 83172 },
            translations: {
              translations: [{ iso_639_1: "de", data: { name: "Maria Wern" } }],
            },
            alternative_titles: {
              results: [
                { iso_3166_1: "DE", title: "Maria Wern, Kripo Gotland" },
                { iso_3166_1: "AT", title: "Maria Wern - Kripo Gotland" },
                { iso_3166_1: "CH", title: "Maria Wern, Kripo Gotland" }, // duplicate of DE
                { iso_3166_1: "US", title: "Maria Wern US Title" }, // non-DACH ignored
                { iso_3166_1: "DE", title: "Maria Wern" }, // same as primary name -> ignored
              ],
            },
          });
        }
        if (url.pathname === "/3/tv/33804/season/10") {
          expect(url.searchParams.get("language")).toBe("de-DE");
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
        return new Response("Not Found", { status: 404 });
      })
    );

    const show = await getShowInfoByTvdbId(83172, new HttpRequestBudget(), 33804);
    expect(show).not.toBeNull();
    expect(show?.id).toBe(83172);
    expect(show?.germanName).toBe("Maria Wern");
    expect(show?.episodeNameLanguage).toBe("de");
    expect(show?.aliases).toEqual([
      { name: "Maria Wern, Kripo Gotland", language: "deu" },
      { name: "Maria Wern - Kripo Gotland", language: "deu" },
    ]);
    expect(show?.episodes).toHaveLength(1);
    expect(show?.episodes[0]).toMatchObject({
      name: "Blutsbande",
      nameLanguage: "de",
      seasonNumber: 10,
      episodeNumber: 1,
      runtime: 87,
    });
    // Direct path skips `/find/83172` completely
    expect(requestedPaths.some((p) => p.startsWith("/3/find/"))).toBe(false);
  });

  it("falls back to /find/{tvdbId} when knownTmdbId has a mismatched external_ids.tvdb_id or returns 404", async () => {
    const requestedPaths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        requestedPaths.push(url.pathname);
        if (url.pathname === "/3/tv/99999") {
          // Wrong series (tvdb_id mismatch) -> must NOT be trusted
          return Response.json({
            id: 99999,
            name: "Wrong Show",
            seasons: [{ season_number: 1 }],
            external_ids: { tvdb_id: 11111 },
          });
        }
        if (url.pathname === "/3/tv/88888") {
          return new Response("Not Found", { status: 404 });
        }
        if (url.pathname === "/3/find/83172") {
          return Response.json({ tv_results: [{ id: 33804, name: "Maria Wern" }] });
        }
        if (url.pathname === "/3/tv/33804") {
          return Response.json({
            id: 33804,
            name: "Maria Wern",
            seasons: [{ season_number: 10 }],
            external_ids: { tvdb_id: 83172 },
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
        return new Response("Not Found", { status: 404 });
      })
    );

    const fromMismatch = await getShowInfoByTvdbId(83172, new HttpRequestBudget(), 99999);
    expect(fromMismatch?.name).toBe("Maria Wern");
    expect(requestedPaths).toEqual([
      "/3/tv/99999",
      "/3/find/83172",
      "/3/tv/33804",
      "/3/tv/33804/season/10",
    ]);

    requestedPaths.length = 0;
    clearMetadataCaches();

    const from404 = await getShowInfoByTvdbId(83172, new HttpRequestBudget(), 88888);
    expect(from404?.name).toBe("Maria Wern");
    expect(requestedPaths).toEqual([
      "/3/tv/88888",
      "/3/find/83172",
      "/3/tv/33804",
      "/3/tv/33804/season/10",
    ]);
  });

  it("refuses legacy non-Bearer TMDB API keys without issuing requests", async () => {
    configuredTmdbKey = "legacy-v3-api-key-not-jwt";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    expect(await getShowInfoByTvdbId(83172, new HttpRequestBudget(), 33804)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("batches 55+ seasons (incl. Season 0 Specials) via append_to_response inside default budget and tolerates partial batch failure", async () => {
    const requestedUrls: string[] = [];
    const seasons = Array.from({ length: 56 }, (_, idx) => ({ season_number: idx })); // 0..55

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        requestedUrls.push(`${url.pathname}${url.search}`);
        const append = url.searchParams.get("append_to_response") ?? "";
        if (url.pathname === "/3/tv/65432" && append.includes("external_ids")) {
          return Response.json({
            id: 65432,
            name: "Tatort",
            original_name: "Tatort",
            seasons,
            external_ids: { tvdb_id: 83214 },
            translations: {
              translations: [{ iso_639_1: "de", data: { name: "Tatort" } }],
            },
          });
        }
        if (url.pathname === "/3/tv/65432" && append.startsWith("season/")) {
          const payload: Record<string, unknown> = { id: 65432 };
          for (const part of append.split(",")) {
            const seasonNum = Number(part.slice("season/".length));
            payload[part] = {
              episodes: [
                {
                  name: seasonNum === 0 ? "Tatort Spezial" : `Fall Staffel ${seasonNum}`,
                  season_number: seasonNum,
                  episode_number: 1,
                  air_date: "2024-01-01",
                  runtime: 90,
                },
              ],
            };
          }
          return Response.json(payload);
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const tatort = await getShowInfoByTvdbId(83214, new HttpRequestBudget(), 65432);
    expect(tatort).not.toBeNull();
    // 1 details + 3 batched requests (20 + 20 + 16 = 56 seasons) = 4 requests total (well under 32 cap)
    expect(requestedUrls).toHaveLength(4);
    expect(tatort?.episodes).toHaveLength(56);
    expect(tatort?.episodes[0]).toMatchObject({
      seasonNumber: 0,
      episodeNumber: 1,
      name: "Tatort Spezial",
    });
    expect(tatort?.episodes.at(-1)).toMatchObject({
      seasonNumber: 55,
      episodeNumber: 1,
      name: "Fall Staffel 55",
    });

    // Partial batch failure (older batch 2 returns 500) preserves newest 20 seasons WITHOUT poisoning tvdbCache
    clearMetadataCaches();
    let failOlderBatch = true;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        const append = url.searchParams.get("append_to_response") ?? "";
        if (append.includes("external_ids")) {
          return Response.json({
            id: 65433,
            name: "Partial Show",
            seasons: Array.from({ length: 25 }, (_, i) => ({ season_number: i + 1 })),
            external_ids: { tvdb_id: 83215 },
          });
        }
        if (failOlderBatch && append.includes("season/5")) {
          return new Response("Server Error", { status: 500 });
        }
        const payload: Record<string, unknown> = { id: 65433 };
        for (const part of append.split(",")) {
          const seasonNum = Number(part.slice("season/".length));
          payload[part] = {
            episodes: [
              {
                name: `Folge S${seasonNum}`,
                season_number: seasonNum,
                episode_number: 1,
                air_date: "2024-01-01",
                runtime: 45,
              },
            ],
          };
        }
        return Response.json(payload);
      })
    );

    const partial = await getShowInfoByTvdbId(83215, new HttpRequestBudget(12, 5_000), 65433);
    expect(partial?.episodes).toHaveLength(20);
    // Newest seasons (6..25) were fetched first, not 1..20
    expect(partial?.episodes.at(-1)?.seasonNumber).toBe(25);
    expect(partial?.episodes[0]?.seasonNumber).toBe(6);

    // Because partial was NOT cached in tvdbCache, recovering TMDB immediately loads all 25 seasons
    failOlderBatch = false;
    const recovered = await getShowInfoByTvdbId(83215, new HttpRequestBudget(12, 5_000), 65433);
    expect(recovered?.episodes).toHaveLength(25);

    // Malformed Season 0 payload & duplicate season_number entries never wipe regular seasons or duplicate episodes
    clearMetadataCaches();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        const append = url.searchParams.get("append_to_response") ?? "";
        if (append.includes("external_ids")) {
          return Response.json({
            id: 65434,
            name: "Dupe & Bad Specials",
            seasons: [{ season_number: 0 }, { season_number: 1 }, { season_number: 1 }],
            external_ids: { tvdb_id: 83216 },
          });
        }
        return Response.json({
          id: 65434,
          "season/0": { episodes: null }, // malformed specials payload
          "season/1": {
            episodes: [
              {
                name: "Eins",
                season_number: 1,
                episode_number: 1,
                air_date: "2024-01-01",
                runtime: 45,
              },
              {
                name: "Eins",
                season_number: 1,
                episode_number: 1,
                air_date: "2024-01-01",
                runtime: 45,
              },
            ],
          },
        });
      })
    );
    const clean = await getShowInfoByTvdbId(83216, new HttpRequestBudget(8, 5_000), 65434);
    expect(clean?.episodes).toHaveLength(1);
    expect(clean?.episodes[0]).toMatchObject({ seasonNumber: 1, episodeNumber: 1, name: "Eins" });
  });

  it("does not cache incomplete series metadata when an isolated Season-0 chunk fails with HTTP 500", async () => {
    clearMetadataCaches();
    let failSeasonZero = true;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        const append = url.searchParams.get("append_to_response") ?? "";
        if (append.includes("external_ids")) {
          // 20 regular seasons + Season 0 -> Chunk 1 = [20..1], Chunk 2 = [0]
          return Response.json({
            id: 65435,
            name: "Twenty Plus Specials",
            seasons: [
              { season_number: 0 },
              ...Array.from({ length: 20 }, (_, i) => ({ season_number: i + 1 })),
            ],
            external_ids: { tvdb_id: 83217 },
          });
        }
        if (url.pathname === "/3/tv/65435/season/0") {
          if (failSeasonZero) return new Response("Internal Server Error", { status: 500 });
          return Response.json({
            episodes: [
              {
                name: "Weihnachts-Special",
                season_number: 0,
                episode_number: 1,
                air_date: "2024-12-25",
                runtime: 60,
              },
            ],
          });
        }
        const payload: Record<string, unknown> = { id: 65435 };
        for (const key of append.split(",").filter(Boolean)) {
          const seasonNum = Number(key.replace("season/", ""));
          payload[key] = {
            episodes: [
              {
                name: `Folge S${seasonNum}`,
                season_number: seasonNum,
                episode_number: 1,
                air_date: "2024-01-01",
                runtime: 45,
              },
            ],
          };
        }
        return Response.json(payload);
      })
    );

    const partial = await getShowInfoByTvdbId(83217, new HttpRequestBudget(12, 5_000), 65435);
    expect(partial?.episodes).toHaveLength(20);
    expect(partial?.episodes.some((ep) => ep.seasonNumber === 0)).toBe(false);

    // Because sawFatalError prevented caching, recovering Season 0 loads the special without clearing cache.
    failSeasonZero = false;
    const full = await getShowInfoByTvdbId(83217, new HttpRequestBudget(12, 5_000), 65435);
    expect(full?.episodes).toHaveLength(21);
    expect(
      full?.episodes.some((ep) => ep.seasonNumber === 0 && ep.name === "Weihnachts-Special")
    ).toBe(true);
  });

  it("resolves TVDB IDs from tmdbId and imdbId without Sonarr via TMDB external_ids/find (Welle 1 P3)", async () => {
    const { resolveTvdbIdByExternalId } = await import("./series");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const href = String(input);
        if (href.includes("/find/tt9876543?external_source=imdb_id")) {
          return Response.json({ tv_results: [{ id: 55112 }] });
        }
        if (href.includes("/tv/55112/external_ids")) {
          return Response.json({ tvdb_id: 441122 });
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    expect(
      await resolveTvdbIdByExternalId({ tmdbId: 55112 }, new HttpRequestBudget(4, 5_000))
    ).toBe(441122);
    expect(
      await resolveTvdbIdByExternalId({ imdbId: "tt9876543" }, new HttpRequestBudget(4, 5_000))
    ).toBe(441122);

    // Cycle 1 P2.5: INT32 overflow rejected and malformed 200 payload is NOT cached as a definitive miss
    expect(
      await resolveTvdbIdByExternalId({ tmdbId: 3_000_000_000 }, new HttpRequestBudget(4, 5_000))
    ).toBeNull();
    let malformedCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => {
        malformedCalls++;
        if (malformedCalls === 1) return Response.json({ tvdb_id: 9_999_999_999 });
        return Response.json({ tvdb_id: 441199 });
      })
    );
    expect(
      await resolveTvdbIdByExternalId({ tmdbId: 55119 }, new HttpRequestBudget(4, 5_000))
    ).toBeNull();
    expect(
      await resolveTvdbIdByExternalId({ tmdbId: 55119 }, new HttpRequestBudget(4, 5_000))
    ).toBe(441199);
  });
});
