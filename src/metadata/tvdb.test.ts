import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMetadataCaches } from "@/lib/cache";
import { HttpRequestBudget } from "@/lib/fetch-retry";

const state = vi.hoisted(() => ({
  tvdbKey: "synthetic-tvdb-key" as string | null,
  tvdbPin: "synthetic-pin" as string | null,
  tmdbKey: "eyJsynthetic-tmdb-token" as string | null,
}));

const prismaMocks = vi.hoisted(() => ({
  tvdbSeries: {
    findUnique: vi.fn(async (): Promise<unknown> => null),
    upsert: vi.fn(async () => ({})),
  },
  tvdbEpisode: {
    deleteMany: vi.fn(async () => ({ count: 0 })),
    createMany: vi.fn(async () => ({ count: 0 })),
  },
  topicCategory: {
    findUnique: vi.fn(async () => null),
    findMany: vi.fn(async () => []),
    upsert: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})),
  },
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMocks,
  writeTransaction: vi.fn(async (cb: (tx: typeof prismaMocks) => Promise<unknown>) =>
    cb(prismaMocks)
  ),
}));

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn(async () => null),
  getSettings: vi.fn(async () => ({
    "api.tvdb.key": state.tvdbKey,
    "api.tvdb.pin": state.tvdbPin,
    "api.tmdb.key": state.tmdbKey,
  })),
  getCredentialSetting: vi.fn(async (key: string) => {
    if (key === "api.tvdb.key") return state.tvdbKey;
    if (key === "api.tvdb.pin") return state.tvdbPin;
    if (key === "api.tmdb.key") return state.tmdbKey;
    return null;
  }),
}));

vi.mock("@/metadata/shows-catalogue", () => ({
  loadLocalShows: vi.fn(async () => {}),
  getLocalShow: vi.fn(() => null),
  readBundledLocalShow: vi.fn(async () => null),
  supplementLocalShow: vi.fn((_local: unknown, show: unknown) => show),
}));

import { getShowInfoByTvdbId as getTvdbShow } from "./tvdb";
import { getBaseSeriesMetadata } from "./series";
import { getCategoriesForTopics, getCategoryForTopic } from "./category";

beforeEach(() => {
  vi.clearAllMocks();
  state.tvdbKey = "synthetic-tvdb-key";
  state.tvdbPin = "synthetic-pin";
  state.tmdbKey = "eyJsynthetic-tmdb-token";
  clearMetadataCaches();
});

afterEach(() => {
  clearMetadataCaches();
  vi.unstubAllGlobals();
});

describe("TVDB v4 localization, TVDB+TMDB fallback, and TopicCategory hygiene (B2)", () => {
  it("resolves TVDB v4 German series name via /translations/deu and paginates /episodes/default/deu with English fallback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/v4/login") {
          return Response.json({ status: "success", data: { token: "tvdb-jwt-1" } });
        }
        if (url.pathname === "/v4/series/42001/extended") {
          return Response.json({
            status: "success",
            data: {
              id: 42001,
              name: "English Crime Show",
              nameTranslations: ["eng", "deu"], // TVDB v4 returns language code array, NOT map
              aliases: [
                { language: "deu", name: "Krimi am Meer" },
                { language: "eng", name: "English Alias" },
              ],
              episodes: [
                {
                  name: "English Ep 1",
                  aired: "2024-01-01",
                  runtime: 45,
                  seasonNumber: 1,
                  number: 1,
                },
                {
                  name: "English Ep 2",
                  aired: "2024-01-08",
                  runtime: 45,
                  seasonNumber: 1,
                  number: 2,
                },
              ],
            },
          });
        }
        if (url.pathname === "/v4/series/42001/translations/deu") {
          return Response.json({ status: "success", data: { name: "Deutscher Krimi" } });
        }
        if (
          url.pathname === "/v4/series/42001/episodes/default/deu" &&
          url.searchParams.get("page") === "0"
        ) {
          return Response.json({
            status: "success",
            data: {
              episodes: [
                {
                  name: "Deutscher Titel Eins",
                  aired: "2024-01-01",
                  runtime: 45,
                  seasonNumber: 1,
                  number: 1,
                },
                // Ep 2 has empty German title -> must retain English Ep 2 fallback!
                {
                  name: "",
                  aired: "2024-01-08",
                  runtime: 45,
                  seasonNumber: 1,
                  number: 2,
                },
              ],
            },
            links: { next: "https://api4.thetvdb.com/v4/series/42001/episodes/default/deu?page=1" },
          });
        }
        if (
          url.pathname === "/v4/series/42001/episodes/default/deu" &&
          url.searchParams.get("page") === "1"
        ) {
          return Response.json({
            status: "success",
            data: {
              episodes: [
                {
                  name: "Deutscher Titel Drei",
                  aired: "2024-01-15",
                  runtime: 45,
                  seasonNumber: 1,
                  number: 3,
                },
              ],
            },
            links: { next: null },
          });
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const show = await getTvdbShow(42001, new HttpRequestBudget(12, 5_000));
    expect(show).not.toBeNull();
    expect(show?.germanName).toBe("Deutscher Krimi");
    expect(show?.episodeNameLanguage).toBe("de");
    expect(show?.aliases).toEqual([{ language: "deu", name: "Krimi am Meer" }]);
    expect(show?.episodes).toHaveLength(3);
    expect(show?.episodes[0]).toMatchObject({
      seasonNumber: 1,
      episodeNumber: 1,
      name: "Deutscher Titel Eins",
      nameLanguage: "de",
      alternateNames: ["English Ep 1"],
    });
    expect(show?.episodes[1]).toMatchObject({
      seasonNumber: 1,
      episodeNumber: 2,
      name: "English Ep 2",
    });
    expect(show?.episodes[2]).toMatchObject({
      seasonNumber: 1,
      episodeNumber: 3,
      name: "Deutscher Titel Drei",
      nameLanguage: "de",
    });
  });

  it("enriches non-German TVDB series via TMDB instead of shadowing TMDB German episodes & DACH aliases", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.hostname === "api4.thetvdb.com") {
          if (url.pathname === "/v4/login") {
            return Response.json({ status: "success", data: { token: "tvdb-jwt-2" } });
          }
          if (url.pathname === "/v4/series/83172/extended") {
            return Response.json({
              status: "success",
              data: {
                id: 83172,
                name: "Maria Wern",
                nameTranslations: ["eng"], // No German translation on TVDB
                aliases: [],
                episodes: [
                  {
                    name: "Blood-bound",
                    aired: "2026-09-25",
                    runtime: 87,
                    seasonNumber: 10,
                    number: 1,
                  },
                ],
              },
            });
          }
          return new Response("Not Found", { status: 404 });
        }
        if (url.hostname === "api.themoviedb.org") {
          if (url.pathname === "/3/find/83172") {
            return Response.json({ tv_results: [{ id: 33804, name: "Maria Wern" }] });
          }
          if (url.pathname === "/3/tv/33804") {
            return Response.json({
              id: 33804,
              name: "Maria Wern",
              original_name: "Maria Wern",
              seasons: [{ season_number: 10 }],
              external_ids: { tvdb_id: 83172 },
              translations: { translations: [{ iso_639_1: "de", data: { name: "Maria Wern" } }] },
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
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const base = await getBaseSeriesMetadata(83172, new HttpRequestBudget(12, 5_000));
    expect(base).not.toBeNull();
    expect(base?.episodeNameLanguage).toBe("de");
    expect(base?.aliases).toContainEqual({ name: "Maria Wern, Kripo Gotland", language: "deu" });
    expect(base?.episodes[0]).toMatchObject({
      seasonNumber: 10,
      episodeNumber: 1,
      name: "Blutsbande",
      alternateNames: ["Blood-bound"],
    });
  });

  it("never poisons TopicCategory on missing TMDB key or 502, retries P2002 upsert race, refreshes expired unknown, and caps fan-out", async () => {
    // 1. Missing TMDB key -> returns "unknown" without writing to DB
    state.tmdbKey = null;
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    expect(await getCategoryForTopic("Unbekannt")).toBe("unknown");
    expect(prismaMocks.topicCategory.upsert).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    const batchMissing = await getCategoriesForTopics(["A", "B", "C"]);
    expect([...batchMissing.values()]).toEqual(["unknown", "unknown", "unknown"]);
    expect(prismaMocks.topicCategory.upsert).not.toHaveBeenCalled();

    // 2. Transient 502 error -> returns "unknown" without persisting into TopicCategory
    state.tmdbKey = "eyJsynthetic-tmdb-token";
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => new Response("Bad Gateway", { status: 502 }))
    );
    expect(await getCategoryForTopic("TransientErrorTopic")).toBe("unknown");
    expect(prismaMocks.topicCategory.upsert).not.toHaveBeenCalled();

    // 3. Expired "unknown" (>24h) refreshes via TMDB and handles P2002 upsert race cleanly
    prismaMocks.topicCategory.findUnique.mockResolvedValueOnce({
      id: "tc-1",
      topic: "Neue Serie",
      category: "unknown",
      tmdbId: null,
      cachedAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
    } as never);
    prismaMocks.topicCategory.upsert.mockRejectedValueOnce(
      Object.assign(new Error("Unique constraint"), { code: "P2002" })
    );
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ results: [{ id: 901, media_type: "tv", name: "Neue Serie" }] })
      )
    );
    expect(await getCategoryForTopic("Neue Serie")).toBe("tv");
    expect(prismaMocks.topicCategory.upsert).toHaveBeenCalledTimes(1);
    expect(prismaMocks.topicCategory.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { topic: "Neue Serie" },
        data: expect.objectContaining({ category: "tv", tmdbId: 901 }),
      })
    );

    // 4. Fan-out cap: 30 uncached topics issue at most 20 TMDB requests
    let tmdbLookupCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => {
        tmdbLookupCount++;
        return Response.json({ results: [] });
      })
    );
    const thirtyTopics = Array.from({ length: 30 }, (_, i) => `Topic-${i}`);
    const batchResult = await getCategoriesForTopics(thirtyTopics);
    expect(batchResult.size).toBe(30);
    expect(tmdbLookupCount).toBe(20);

    // 5. Non-P2002 DB write error in persistTopicCategory degrades without throwing HTTP 500,
    //    and stale known category ("tv") is preserved on transient refresh failure + person name:null accepted.
    prismaMocks.topicCategory.findUnique.mockResolvedValueOnce({
      id: "tc-stale",
      topic: "StaleShow",
      category: "tv",
      tmdbId: 500,
      cachedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
    } as never);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => new Response("Unavailable", { status: 503 }))
    );
    expect(await getCategoryForTopic("StaleShow")).toBe("tv");

    prismaMocks.topicCategory.findUnique.mockResolvedValueOnce(null);
    prismaMocks.topicCategory.upsert.mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({
          results: [
            { id: 1, media_type: "person", name: null, title: null },
            { id: 777, media_type: "movie", title: "Valid Film" },
          ],
        })
      )
    );
    expect(await getCategoryForTopic("BusyDbTopic")).toBe("movie");
  });

  it("refuses air-date-conflicting TMDB title overlays, preserves verified German TVDB titles, and skips DB persist on failed TMDB enrichment", async () => {
    // Partially-German TVDB show (1 of 3 episodes German):
    // - S01E01 has verified German TVDB title -> must NOT be overwritten by TMDB
    // - S01E02 has conflicting UTC air date between TVDB and TMDB -> must NOT overlay TMDB title
    // - S01E03 has matching air date -> overlays TMDB German title
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.hostname === "api4.thetvdb.com") {
          if (url.pathname === "/v4/login") {
            return Response.json({ status: "success", data: { token: "tvdb-jwt-3" } });
          }
          if (url.pathname === "/v4/series/99001/extended") {
            return Response.json({
              status: "success",
              data: {
                id: 99001,
                name: "Split Series",
                nameTranslations: ["eng", "deu"],
                aliases: [],
                episodes: [
                  { name: "Ep 1 En", aired: "2024-01-01", runtime: 45, seasonNumber: 1, number: 1 },
                  { name: "Ep 2 En", aired: "2024-01-08", runtime: 45, seasonNumber: 1, number: 2 },
                  { name: "Ep 3 En", aired: "2024-01-15", runtime: 45, seasonNumber: 1, number: 3 },
                ],
              },
            });
          }
          if (url.pathname === "/v4/series/99001/translations/deu") {
            return Response.json({ status: "success", data: { name: "Geteilte Serie" } });
          }
          if (url.pathname === "/v4/series/99001/episodes/default/deu") {
            return Response.json({
              status: "success",
              data: {
                episodes: [
                  {
                    name: "Verifizierter TVDB Titel",
                    aired: "2024-01-01",
                    runtime: 45,
                    seasonNumber: 1,
                    number: 1,
                  },
                ],
              },
              links: { next: null },
            });
          }
        }
        if (url.hostname === "api.themoviedb.org") {
          if (url.pathname === "/3/find/99001") {
            return Response.json({ tv_results: [{ id: 55001, name: "Split Series" }] });
          }
          if (url.pathname === "/3/tv/55001") {
            return Response.json({
              id: 55001,
              name: "Split Series",
              seasons: [{ season_number: 1 }],
              external_ids: { tvdb_id: 99001 },
            });
          }
          if (url.pathname === "/3/tv/55001/season/1") {
            return Response.json({
              episodes: [
                {
                  name: "TMDB Fallback 1",
                  season_number: 1,
                  episode_number: 1,
                  air_date: "2024-01-01",
                  runtime: 45,
                },
                {
                  name: "Wrong Split Ep 2",
                  season_number: 1,
                  episode_number: 2,
                  air_date: "2023-06-01",
                  runtime: 45,
                },
                {
                  name: "Deutscher TMDB Titel 3",
                  season_number: 1,
                  episode_number: 3,
                  air_date: "2024-01-15",
                  runtime: 45,
                },
              ],
            });
          }
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const merged = await getBaseSeriesMetadata(99001, new HttpRequestBudget(16, 5_000));
    expect(merged?.episodes[0].name).toBe("Verifizierter TVDB Titel");
    expect(merged?.episodes[1].name).toBe("Ep 2 En"); // air-date mismatch blocked wrong overlay
    expect(merged?.episodes[2].name).toBe("Deutscher TMDB Titel 3");
    expect(prismaMocks.tvdbSeries.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ slug: "tmdb:de" }),
      })
    );

    // Transient TMDB failure on English TVDB show must NOT persist un-localized TVDB row to DB,
    // and must NOT taint tvdbCache's live cached TVDB object so recovery persists immediately.
    vi.clearAllMocks();
    clearMetadataCaches();
    let tmdbDown = true;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.hostname === "api4.thetvdb.com") {
          if (url.pathname === "/v4/login") {
            return Response.json({ status: "success", data: { token: "tvdb-jwt-4" } });
          }
          if (url.pathname === "/v4/series/99002/extended") {
            return Response.json({
              status: "success",
              data: {
                id: 99002,
                name: "English Only",
                nameTranslations: ["eng"],
                aliases: [],
                episodes: [
                  { name: "Ep 1", aired: "2024-01-01", runtime: 45, seasonNumber: 1, number: 1 },
                ],
              },
            });
          }
          return new Response("Not Found", { status: 404 });
        }
        if (tmdbDown) return new Response("TMDB Down", { status: 503 });
        if (url.pathname === "/3/find/99002") {
          return Response.json({ tv_results: [{ id: 55002, name: "English Only" }] });
        }
        if (url.pathname === "/3/tv/55002") {
          return Response.json({
            id: 55002,
            name: "English Only",
            seasons: [{ season_number: 1 }],
            external_ids: { tvdb_id: 99002 },
          });
        }
        if (url.pathname === "/3/tv/55002/season/1") {
          return Response.json({
            episodes: [
              {
                name: "Deutscher Recovery Titel",
                season_number: 1,
                episode_number: 1,
                air_date: "2024-01-01",
                runtime: 45,
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const fallback = await getBaseSeriesMetadata(99002, new HttpRequestBudget(12, 5_000));
    expect(fallback?.name).toBe("English Only");
    expect(prismaMocks.tvdbSeries.upsert).not.toHaveBeenCalled();

    // Recover TMDB WITHOUT clearing tvdbCache: cached TVDB object must remain clean & persist merge!
    tmdbDown = false;
    const recovered = await getBaseSeriesMetadata(99002, new HttpRequestBudget(12, 5_000));
    expect(recovered?.episodes[0].name).toBe("Deutscher Recovery Titel");
    expect(prismaMocks.tvdbSeries.upsert).toHaveBeenCalledTimes(1);
  });

  it("persists partial German localization per-coordinate without weakening Sonarr's English conflict guard and debits parent HttpRequestBudget", async () => {
    const { getBaseSeriesMetadata, readPersistentTvdbSeries } = await import("./series");
    const { mergeSonarrShow } = await import("./sonarr-metadata");
    state.tmdbKey = null;

    let fetchCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (input) => {
        fetchCount++;
        const url = new URL(String(input));
        if (url.pathname === "/v4/login") {
          return Response.json({ status: "success", data: { token: "tvdb-jwt-partial" } });
        }
        if (url.pathname === "/v4/series/99003/extended") {
          return Response.json({
            status: "success",
            data: {
              id: 99003,
              name: "Mostly English Show",
              nameTranslations: ["eng", "deu"],
              aliases: [],
              episodes: [
                {
                  name: "English One",
                  aired: "2024-03-01",
                  runtime: 45,
                  seasonNumber: 1,
                  number: 1,
                },
                {
                  name: "English Two",
                  aired: "2024-03-08",
                  runtime: 45,
                  seasonNumber: 1,
                  number: 2,
                },
                {
                  name: "English Three",
                  aired: "2024-03-15",
                  runtime: 45,
                  seasonNumber: 1,
                  number: 3,
                },
              ],
            },
          });
        }
        if (url.pathname === "/v4/series/99003/translations/deu") {
          return Response.json({ status: "success", data: { name: "Mostly English Show" } });
        }
        if (url.pathname === "/v4/series/99003/episodes/default/deu") {
          // Only 1 of 3 episodes has a German translation (<50% -> series is NOT predominantly German).
          return Response.json({
            status: "success",
            data: {
              episodes: [
                {
                  name: "Erste Deutsche Folge",
                  aired: "2024-03-01",
                  runtime: 45,
                  seasonNumber: 1,
                  number: 1,
                },
              ],
            },
          });
        }
        return new Response("Not Found", { status: 404 });
      })
    );

    const parentBudget = new HttpRequestBudget(12, 10_000);
    const live = await getBaseSeriesMetadata(99003, parentBudget);
    expect(live?.episodeNameLanguage).toBeUndefined();
    expect(live?.episodes[0].nameLanguage).toBe("de");
    expect(live?.episodes[1].nameLanguage).toBeUndefined();
    // Every HTTP attempt (including fetchTvdbGermanEpisodes via createSubBudget) must debit parentBudget.
    expect(fetchCount).toBeGreaterThanOrEqual(3);
    expect(parentBudget.remainingAttempts).toBe(12 - fetchCount);

    // Persisted slug must encode only the German coordinate, NEVER whole-series "tmdb:de".
    expect(prismaMocks.tvdbSeries.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ slug: "partial:de:1:1" }),
      })
    );

    // Reload from DB and verify Sonarr's English title-mismatch guard remains active on S01E02
    // while S01E01 merges cleanly across languages on matching air date.
    prismaMocks.tvdbSeries.findUnique.mockResolvedValueOnce({
      id: 99003,
      name: "Mostly English Show",
      germanName: "Mostly English Show",
      slug: "partial:de:1:1",
      aliases: "[]",
      expiresAt: new Date(Date.now() + 60_000),
      episodes: [
        {
          seasonNumber: 1,
          episodeNumber: 1,
          name: "Erste Deutsche Folge",
          aired: new Date("2024-03-01T00:00:00.000Z"),
          runtime: 45,
        },
        {
          seasonNumber: 1,
          episodeNumber: 2,
          name: "English Two",
          aired: new Date("2024-03-08T00:00:00.000Z"),
          runtime: 45,
        },
      ],
    });
    const reloaded = await readPersistentTvdbSeries(99003);
    expect(reloaded?.episodeNameLanguage).toBeUndefined();
    expect(reloaded?.episodes[0].nameLanguage).toBe("de");
    expect(reloaded?.episodes[1].nameLanguage).toBeUndefined();

    const merged = mergeSonarrShow(reloaded, {
      series: {
        sonarrId: 101,
        tvdbId: 99003,
        title: "Mostly English Show",
        monitored: true,
        aliases: [],
      },
      episodes: [
        {
          sonarrId: 1001,
          seriesId: 101,
          seasonNumber: 1,
          episodeNumber: 1,
          title: "English One",
          aired: new Date("2024-03-01T00:00:00.000Z"),
          airedDay: "2024-03-01",
          expectedRuntimeSeconds: 2700,
          monitored: true,
          hasFile: false,
        },
        {
          sonarrId: 1002,
          seriesId: 101,
          seasonNumber: 1,
          episodeNumber: 2,
          title: "Completely Different Wrong Episode",
          aired: new Date("2024-03-08T00:00:00.000Z"),
          airedDay: "2024-03-08",
          expectedRuntimeSeconds: 2700,
          monitored: true,
          hasFile: false,
        },
      ],
    });
    expect(merged?.sonarrBlockedCoordinates).not.toContain("1:1");
    expect(merged?.sonarrBlockedCoordinates).toContain("1:2");
  });
});
