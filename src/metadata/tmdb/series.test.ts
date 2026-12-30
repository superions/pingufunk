import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMetadataCaches } from "@/lib/cache";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { mapYoutubeEpisodes } from "@/lib/youtube-mapping";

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

describe("TMDB series lookup, batching & Season 0 specials (S2.2 + R2.3)", () => {
  it("extracts DACH alternative_titles, includes Season 0 specials via batched append_to_response, and uses knownTmdbId directly", async () => {
    const requestedPaths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const url = new URL(String(input));
        requestedPaths.push(`${url.pathname}${url.search}`);
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(
          "Bearer eyJsynthetic-read-access-token"
        );
        if (
          url.pathname === "/3/tv/33804" &&
          url.searchParams.get("append_to_response") ===
            "translations,alternative_titles,external_ids"
        ) {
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
        if (
          url.pathname === "/3/tv/33804" &&
          url.searchParams.get("language") === "de-DE" &&
          url.searchParams.get("append_to_response") === "season/0,season/10"
        ) {
          return Response.json({
            id: 33804,
            "season/0": {
              episodes: [
                {
                  name: "Weihnachtsspecial",
                  season_number: 0,
                  episode_number: 1,
                  air_date: "2025-12-24",
                  runtime: 60,
                },
              ],
            },
            "season/10": {
              episodes: [
                {
                  name: "Blutsbande",
                  season_number: 10,
                  episode_number: 1,
                  air_date: "2026-09-25",
                  runtime: 87,
                },
              ],
            },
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
    expect(show?.episodes).toHaveLength(2);
    expect(show?.episodes[0]).toMatchObject({
      name: "Weihnachtsspecial",
      nameLanguage: "de",
      seasonNumber: 0,
      episodeNumber: 1,
      runtime: 60,
    });
    expect(show?.episodes[1]).toMatchObject({
      name: "Blutsbande",
      nameLanguage: "de",
      seasonNumber: 10,
      episodeNumber: 1,
      runtime: 87,
    });
    // Direct path skips `/find/83172` and fetches both seasons in a single batched call.
    expect(requestedPaths).toHaveLength(2);
    expect(requestedPaths.some((p) => p.startsWith("/3/find/"))).toBe(false);

    // YouTube regular-episode mapping continues to safely ignore Season 0 specials.
    const ytMapped = mapYoutubeEpisodes(
      {
        kind: "series",
        targetId: 83172,
        channelId: "UC1234567890123456789012",
        sourceId: "PL1234567890123456",
        name: "Maria Wern",
        enabled: true,
        sourceNumbering: "canonical",
      },
      show!,
      [],
      "a".repeat(64)
    );
    expect(ytMapped.rows.map((r) => `${r.season}:${r.episode}`)).toEqual(["10:1"]);
  });

  it("batches a 55-season long-running series (incl. Season 0) in <= 4 HTTP requests", async () => {
    const requestedPaths: string[] = [];
    const seasons = Array.from({ length: 55 }, (_, idx) => ({ season_number: idx }));

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        requestedPaths.push(`${url.pathname}${url.search}`);
        const append = url.searchParams.get("append_to_response") ?? "";
        if (append === "translations,alternative_titles,external_ids") {
          return Response.json({
            id: 4000,
            name: "Tatort",
            original_name: "Tatort",
            seasons,
            external_ids: { tvdb_id: 83214 },
          });
        }
        if (url.pathname === "/3/tv/4000" && url.searchParams.get("language") === "de-DE") {
          const payload: Record<string, unknown> = { id: 4000 };
          for (const key of append.split(",")) {
            const seasonNumber = Number(key.replace("season/", ""));
            payload[key] = {
              episodes: [
                {
                  name: seasonNumber === 0 ? "Tatort Special" : `Folge Staffel ${seasonNumber}`,
                  season_number: seasonNumber,
                  episode_number: 1,
                  air_date: `${1970 + seasonNumber}-01-01`,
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

    const show = await getShowInfoByTvdbId(83214, new HttpRequestBudget(), 4000);
    expect(show).not.toBeNull();
    expect(requestedPaths.length).toBeLessThanOrEqual(4);
    expect(show?.episodes).toHaveLength(55);
    expect(show?.episodes[0]).toMatchObject({
      seasonNumber: 0,
      episodeNumber: 1,
      name: "Tatort Special",
    });
    expect(show?.episodes[54]).toMatchObject({
      seasonNumber: 54,
      episodeNumber: 1,
      name: "Folge Staffel 54",
    });
  });

  it("isolates single failing seasons during batch fallback while failing closed on total season outage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        const append = url.searchParams.get("append_to_response") ?? "";
        if (url.pathname === "/3/tv/5001" && append.includes("external_ids")) {
          return Response.json({
            id: 5001,
            name: "Partial Show",
            seasons: [{ season_number: 1 }, { season_number: 2 }],
            external_ids: { tvdb_id: 95001 },
          });
        }
        if (url.pathname === "/3/tv/5001" && append === "season/1,season/2") {
          return new Response("Gateway Timeout", { status: 504 });
        }
        if (url.pathname === "/3/tv/5001/season/1") {
          return Response.json({
            episodes: [
              {
                name: "Überlebende Folge",
                season_number: 1,
                episode_number: 1,
                air_date: "2024-01-01",
                runtime: 45,
              },
            ],
          });
        }
        if (url.pathname === "/3/tv/5001/season/2") {
          return new Response("Not Found", { status: 404 });
        }
        if (url.pathname === "/3/tv/5002" && append.includes("external_ids")) {
          return Response.json({
            id: 5002,
            name: "Down Show",
            seasons: [{ season_number: 1 }, { season_number: 2 }],
            external_ids: { tvdb_id: 95002 },
          });
        }
        return new Response("Internal Server Error", { status: 500 });
      })
    );

    const partial = await getShowInfoByTvdbId(95001, new HttpRequestBudget(), 5001);
    expect(partial?.episodes).toHaveLength(1);
    expect(partial?.episodes[0]?.name).toBe("Überlebende Folge");

    await expect(getShowInfoByTvdbId(95002, new HttpRequestBudget(), 5002)).rejects.toThrow();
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
