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
});
