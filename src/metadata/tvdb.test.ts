import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMetadataCaches } from "@/lib/cache";
import { HttpRequestBudget } from "@/lib/fetch-retry";

let configuredTvdbKey: string | null = "synthetic-tvdb-key";
let configuredTmdbKey: string | null = null;

const persistedSeriesStore = new Map<
  number,
  {
    id: number;
    name: string;
    germanName: string | null;
    slug: string | null;
    aliases: string | null;
    cachedAt: Date;
    expiresAt: Date;
    episodes: Array<{
      seriesId: number;
      seasonNumber: number;
      episodeNumber: number;
      absoluteNumber: number | null;
      name: string | null;
      aired: Date | null;
      runtime: number | null;
    }>;
  }
>();

const prismaMocks = vi.hoisted(() => ({
  tvdbSeries: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  tvdbEpisode: {
    deleteMany: vi.fn(),
    createMany: vi.fn(),
  },
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMocks,
  writeTransaction: async <T>(fn: (tx: typeof prismaMocks) => Promise<T>) => fn(prismaMocks),
}));

vi.mock("@/lib/settings", () => ({
  getSetting: async () => null,
  getSettings: async (keys: string[]) =>
    Object.fromEntries(
      keys.map((k) => [
        k,
        k === "api.tvdb.key" ? configuredTvdbKey : k === "api.tmdb.key" ? configuredTmdbKey : null,
      ])
    ),
  getCredentialSetting: async (key: string) =>
    key === "api.tvdb.key" ? configuredTvdbKey : key === "api.tmdb.key" ? configuredTmdbKey : null,
}));

vi.mock("./shows-catalogue", () => ({
  loadLocalShows: async () => {},
  getLocalShow: () => null,
  readBundledLocalShow: async () => null,
  supplementLocalShow: (_local: unknown, base: unknown) => base,
}));

import { getShowInfoByTvdbId } from "./tvdb";
import { getBaseSeriesMetadata, resolveSeries } from "./series";

beforeEach(() => {
  configuredTvdbKey = "synthetic-tvdb-key";
  configuredTmdbKey = null;
  persistedSeriesStore.clear();
  clearMetadataCaches();

  prismaMocks.tvdbSeries.findUnique.mockImplementation(
    async ({ where }: { where: { id: number } }) => persistedSeriesStore.get(where.id) ?? null
  );
  prismaMocks.tvdbSeries.upsert.mockImplementation(
    async ({
      where,
      create,
    }: {
      where: { id: number };
      create: {
        id: number;
        name: string;
        germanName: string | null;
        slug: string | null;
        aliases: string | null;
        cachedAt: Date;
        expiresAt: Date;
      };
    }) => {
      persistedSeriesStore.set(where.id, { ...create, episodes: [] });
      return create;
    }
  );
  prismaMocks.tvdbEpisode.deleteMany.mockImplementation(
    async ({ where }: { where: { seriesId: number } }) => {
      const existing = persistedSeriesStore.get(where.seriesId);
      if (existing) existing.episodes = [];
      return { count: 0 };
    }
  );
  prismaMocks.tvdbEpisode.createMany.mockImplementation(
    async ({
      data,
    }: {
      data: Array<{
        seriesId: number;
        seasonNumber: number;
        episodeNumber: number;
        absoluteNumber: number | null;
        name: string | null;
        aired: Date | null;
        runtime: number | null;
      }>;
    }) => {
      for (const row of data) {
        const existing = persistedSeriesStore.get(row.seriesId);
        if (existing) existing.episodes.push(row);
      }
      return { count: data.length };
    }
  );
});

afterEach(() => {
  clearMetadataCaches();
  vi.unstubAllGlobals();
});

describe("TVDB v4 localization, pagination and TMDB anti-shadowing (R2.3)", () => {
  it("loads German series name via /translations/deu, paginates /episodes/default/deu and preserves absoluteNumber", async () => {
    const requestedPaths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        requestedPaths.push(`${url.pathname}${url.search}`);
        if (url.pathname === "/v4/login") {
          return Response.json({ status: "success", data: { token: "tvdb-jwt-token" } });
        }
        if (url.pathname === "/v4/series/12345/extended") {
          return Response.json({
            status: "success",
            data: {
              id: 12345,
              name: "English Title",
              // TVDB v4 returns an array of ISO 639-2 codes, not a { deu: "..." } map.
              nameTranslations: ["eng", "deu", "fra"],
              aliases: [
                { language: "deu", name: "Deutscher Alias" },
                { language: "deu", name: "Deutscher Titel" }, // matches germanName -> deduplicated
                { language: "eng", name: "English Alias" },
              ],
            },
          });
        }
        if (url.pathname === "/v4/series/12345/translations/deu") {
          return Response.json({
            status: "success",
            data: { name: "Deutscher Titel" },
          });
        }
        if (
          url.pathname === "/v4/series/12345/episodes/default/deu" &&
          url.searchParams.get("page") === "0"
        ) {
          return Response.json({
            status: "success",
            data: {
              episodes: [
                {
                  name: "Folge Eins",
                  aired: "2025-01-10",
                  runtime: 45,
                  seasonNumber: 1,
                  number: 1,
                  absoluteNumber: 1,
                },
                {
                  name: "Special",
                  aired: "2025-01-11",
                  runtime: 20,
                  seasonNumber: 0,
                  number: 1,
                  absoluteNumber: 0, // unset sentinel -> omitted
                },
              ],
            },
            links: { next: "https://api4.thetvdb.com/v4/series/12345/episodes/default/deu?page=1" },
          });
        }
        if (
          url.pathname === "/v4/series/12345/episodes/default/deu" &&
          url.searchParams.get("page") === "1"
        ) {
          return Response.json({
            status: "success",
            data: {
              episodes: [
                {
                  name: "Folge Zwei",
                  aired: "2025-01-17",
                  runtime: 46,
                  seasonNumber: 2,
                  number: 1,
                  absoluteNumber: 13,
                },
              ],
            },
            links: { next: null },
          });
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const show = await getShowInfoByTvdbId(12345, new HttpRequestBudget());
    expect(show).not.toBeNull();
    expect(show?.name).toBe("English Title");
    expect(show?.germanName).toBe("Deutscher Titel");
    expect(show?.episodeNameLanguage).toBe("de");
    expect(show?.aliases).toEqual([{ language: "deu", name: "Deutscher Alias" }]);
    expect(show?.episodes).toHaveLength(3);
    expect(show?.episodes[0]).toMatchObject({
      name: "Folge Eins",
      nameLanguage: "de",
      seasonNumber: 1,
      episodeNumber: 1,
      absoluteNumber: 1,
    });
    expect(show?.episodes[1]).toMatchObject({
      name: "Special",
      seasonNumber: 0,
      episodeNumber: 1,
    });
    expect(show?.episodes[1].absoluteNumber).toBeUndefined();
    expect(show?.episodes[2]).toMatchObject({
      name: "Folge Zwei",
      nameLanguage: "de",
      seasonNumber: 2,
      episodeNumber: 1,
      absoluteNumber: 13,
    });
    expect(requestedPaths).toContain("/v4/series/12345/translations/deu");
    expect(requestedPaths).toContain("/v4/series/12345/episodes/default/deu?page=0");
    expect(requestedPaths).toContain("/v4/series/12345/episodes/default/deu?page=1");
  });

  it("falls back to default paginated episodes on /deu 404 and lets TMDB de-DE supplement English-only TVDB metadata", async () => {
    configuredTmdbKey = "eyJsynthetic-tmdb-token";
    const tmdbRequests: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.hostname === "api4.thetvdb.com") {
          if (url.pathname === "/v4/login") {
            return Response.json({ status: "success", data: { token: "tvdb-jwt-token" } });
          }
          if (url.pathname === "/v4/series/54321/extended") {
            return Response.json({
              status: "success",
              data: {
                id: 54321,
                name: "The Bridge",
                nameTranslations: ["eng", "swe"],
                aliases: [],
              },
            });
          }
          if (url.pathname === "/v4/series/54321/episodes/default/deu") {
            return new Response("Not Found", { status: 404 });
          }
          if (url.pathname === "/v4/series/54321/episodes/default") {
            return Response.json({
              status: "success",
              data: {
                episodes: [
                  {
                    name: "Episode One",
                    aired: "2024-03-01",
                    runtime: 58,
                    seasonNumber: 1,
                    number: 1,
                    absoluteNumber: 1,
                  },
                  {
                    name: "Episode Eleven",
                    aired: "2025-03-01",
                    runtime: 59,
                    seasonNumber: 2,
                    number: 1,
                    absoluteNumber: 11,
                  },
                ],
              },
              links: { next: null },
            });
          }
        }
        if (url.hostname === "api.themoviedb.org") {
          tmdbRequests.push(`${url.pathname}${url.search}`);
          if (url.pathname === "/3/tv/7777" && url.search.includes("external_ids")) {
            return Response.json({
              id: 7777,
              name: "The Bridge",
              original_name: "Bron/Broen",
              seasons: [{ season_number: 1 }, { season_number: 2 }],
              external_ids: { tvdb_id: 54321 },
              translations: {
                translations: [{ iso_639_1: "de", data: { name: "Die Brücke" } }],
              },
              alternative_titles: {
                results: [
                  { iso_3166_1: "DE", title: "Die Brücke – Transit in den Tod" },
                  { iso_3166_1: "US", title: "The Bridge US" },
                ],
              },
            });
          }
          if (
            url.pathname === "/3/tv/7777" &&
            url.searchParams.get("append_to_response") === "season/1,season/2"
          ) {
            return Response.json({
              id: 7777,
              "season/1": {
                episodes: [
                  {
                    name: "Der Fund",
                    season_number: 1,
                    episode_number: 1,
                    air_date: "2024-03-01",
                    runtime: 58,
                  },
                ],
              },
              "season/2": {
                episodes: [
                  {
                    name: "Das Schiff",
                    season_number: 2,
                    episode_number: 1,
                    air_date: "2025-03-01",
                    runtime: 59,
                  },
                ],
              },
            });
          }
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const show = await getBaseSeriesMetadata(54321, new HttpRequestBudget(), 7777);
    expect(show).not.toBeNull();
    expect(tmdbRequests.length).toBe(2);
    expect(show?.name).toBe("The Bridge");
    expect(show?.germanName).toBe("Die Brücke");
    expect(show?.episodeNameLanguage).toBe("de");
    expect(show?.aliases).toEqual([{ language: "deu", name: "Die Brücke – Transit in den Tod" }]);
    // TVDB absoluteNumber is preserved while TMDB provides German episode titles & English alternates.
    expect(show?.episodes).toEqual([
      expect.objectContaining({
        seasonNumber: 1,
        episodeNumber: 1,
        absoluteNumber: 1,
        name: "Der Fund",
        nameLanguage: "de",
        alternateNames: ["Episode One"],
      }),
      expect.objectContaining({
        seasonNumber: 2,
        episodeNumber: 1,
        absoluteNumber: 11,
        name: "Das Schiff",
        nameLanguage: "de",
        alternateNames: ["Episode Eleven"],
      }),
    ]);
    // Verify persistent DB cache received absoluteNumber and localized slug.
    const stored = persistedSeriesStore.get(54321);
    expect(stored?.slug).toBe("tmdb:de");
    expect(stored?.episodes.map((ep) => ep.absoluteNumber)).toEqual([1, 11]);
  });

  it("skips redundant TMDB calls when TVDB is already German-localized and fails soft if TMDB supplement errors", async () => {
    configuredTmdbKey = "eyJsynthetic-tmdb-token";
    let tmdbHits = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.hostname === "api.themoviedb.org") {
          tmdbHits++;
          return new Response("Service Unavailable", { status: 503 });
        }
        if (url.pathname === "/v4/login") {
          return Response.json({ status: "success", data: { token: "tvdb-jwt-token" } });
        }
        if (url.pathname === "/v4/series/20001/extended") {
          return Response.json({
            status: "success",
            data: { id: 20001, name: "Tatort", nameTranslations: ["deu"], aliases: [] },
          });
        }
        if (url.pathname === "/v4/series/20001/translations/deu") {
          return Response.json({ status: "success", data: { name: "Tatort" } });
        }
        if (url.pathname === "/v4/series/20001/episodes/default/deu") {
          return Response.json({
            status: "success",
            data: {
              episodes: [
                {
                  name: "Taxi nach Leipzig",
                  aired: "1970-11-29",
                  runtime: 90,
                  seasonNumber: 1970,
                  number: 1,
                  absoluteNumber: 1,
                },
              ],
            },
            links: { next: null },
          });
        }
        if (url.pathname === "/v4/series/20002/extended") {
          return Response.json({
            status: "success",
            data: { id: 20002, name: "English Only", nameTranslations: ["eng"], aliases: [] },
          });
        }
        if (url.pathname === "/v4/series/20002/episodes/default/deu") {
          return new Response("Not Found", { status: 404 });
        }
        if (url.pathname === "/v4/series/20002/episodes/default") {
          return Response.json({
            status: "success",
            data: {
              episodes: [
                {
                  name: "Pilot",
                  aired: "2024-01-01",
                  runtime: 45,
                  seasonNumber: 1,
                  number: 1,
                  absoluteNumber: 1,
                },
              ],
            },
            links: { next: null },
          });
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const localized = await getBaseSeriesMetadata(20001, new HttpRequestBudget());
    expect(localized?.germanName).toBe("Tatort");
    expect(tmdbHits).toBe(0);

    // English-only TVDB attempts TMDB supplement, which returns 503 -> TVDB metadata survives intact.
    const degraded = await getBaseSeriesMetadata(20002, new HttpRequestBudget());
    expect(tmdbHits).toBeGreaterThan(0);
    expect(degraded?.name).toBe("English Only");
    expect(degraded?.episodes[0]?.absoluteNumber).toBe(1);
  });

  it("resolves external imdbid and tmdbid series lookups via TMDB/TVDB without requiring Sonarr (R3.3)", async () => {
    configuredTmdbKey = "eyJsynthetic-tmdb-token";
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.hostname === "api.themoviedb.org") {
          if (
            url.pathname === "/3/find/tt1234567" &&
            url.searchParams.get("external_source") === "imdb_id"
          ) {
            return Response.json({ tv_results: [{ id: 8888 }] });
          }
          if (url.pathname === "/3/tv/8888/external_ids") {
            return Response.json({ tvdb_id: 91234 });
          }
        }
        if (url.hostname === "api4.thetvdb.com") {
          if (url.pathname === "/v4/login") {
            return Response.json({ status: "success", data: { token: "tvdb-jwt-token" } });
          }
          if (url.pathname === "/v4/search/remoteid/tt7654321") {
            return Response.json({ status: "success", data: [{ series: { id: 92345 } }] });
          }
          if (url.pathname === "/v4/series/91234/extended") {
            return Response.json({
              status: "success",
              data: {
                id: 91234,
                name: "Resolved Via TMDB",
                nameTranslations: ["deu"],
                aliases: [],
              },
            });
          }
          if (url.pathname === "/v4/series/91234/translations/deu") {
            return Response.json({ status: "success", data: { name: "Aufgelöst via TMDB" } });
          }
          if (url.pathname === "/v4/series/91234/episodes/default/deu") {
            return Response.json({
              status: "success",
              data: { episodes: [] },
              links: { next: null },
            });
          }
          if (url.pathname === "/v4/series/92345/extended") {
            return Response.json({
              status: "success",
              data: {
                id: 92345,
                name: "Resolved Via TVDB",
                nameTranslations: ["deu"],
                aliases: [],
              },
            });
          }
          if (url.pathname === "/v4/series/92345/translations/deu") {
            return Response.json({ status: "success", data: { name: "Aufgelöst via TVDB" } });
          }
          if (url.pathname === "/v4/series/92345/episodes/default/deu") {
            return Response.json({
              status: "success",
              data: { episodes: [] },
              links: { next: null },
            });
          }
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const viaImdbTmdb = await resolveSeries({ imdbId: "tt1234567" }, new HttpRequestBudget());
    expect(viaImdbTmdb?.id).toBe(91234);
    expect(viaImdbTmdb?.germanName).toBe("Aufgelöst via TMDB");

    const viaTmdbId = await resolveSeries({ tmdbId: 8888 }, new HttpRequestBudget());
    expect(viaTmdbId?.id).toBe(91234);

    // When TMDB has no match (404), TVDB /search/remoteid/{imdbId} resolves without Sonarr
    const viaTvdbRemote = await resolveSeries({ imdbId: "tt7654321" }, new HttpRequestBudget());
    expect(viaTvdbRemote?.id).toBe(92345);
    expect(viaTvdbRemote?.germanName).toBe("Aufgelöst via TVDB");
  });
});
