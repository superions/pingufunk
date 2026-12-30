import { describe, expect, it, vi } from "vitest";
import { MatchType, type ApiResultItem, type TvdbData, type TmdbMovieData } from "@/types";
import {
  applyRulesetFilters,
  matchMovieItems,
  matchSonarrEpisodes,
  parseMultiPartNotation,
} from "./pipeline";
import { filterMatches } from "./ruleset-eval";
import { matchRulesetEpisodeByTitle } from "./title-normalize";

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn(async () => null),
  getMinDurationSeconds: vi.fn(async () => 300),
}));

vi.mock("@/matching/ruleset-generator", () => ({
  getGeneratedRulesets: vi.fn(async () => []),
  generateRulesetForShow: vi.fn(async () => null),
  getGeneratedRulesetByTvdbId: vi.fn(async () => null),
}));

const { getBaseSeriesMetadataMock } = vi.hoisted(() => ({
  getBaseSeriesMetadataMock: vi.fn<(tvdbId: number) => Promise<TvdbData | null>>(async () => null),
}));

vi.mock("@/metadata", () => ({
  getBaseSeriesMetadata: getBaseSeriesMetadataMock,
}));
import {
  programmeItem,
  programmeShow,
  pairedProgrammeItem,
  pairedProgrammeShow,
} from "../../tests/fixtures/mediathek-programme";

function makeItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "ARD",
    topic: "Tatort",
    title: "Grauroter Morgen",
    description: "",
    duration: 5300,
    size: 1_400_000_000,
    filmlisteTimestamp: 1_700_000_000,
    url_website: "https://www.ardmediathek.de/video/tatort/1",
    url_video: "https://cdn.ard.example/tatort.mp4",
    url_video_hd: "https://cdn.ard.example/tatort-hd.mp4",
    url_video_low: "",
    audioLanguage: "de",
    ...overrides,
  };
}

describe("Pillar 4 linear matching pipeline regressions (A5.1)", () => {
  it("matches Grauroter Morgen and Schmale Schultern (hyphen normalization) against metadata", () => {
    const show: TvdbData = {
      id: 83214,
      name: "Tatort",
      germanName: "Tatort",
      aliases: [],
      episodes: [
        {
          seasonNumber: 2024,
          episodeNumber: 12,
          name: "Grauroter Morgen",
          aired: new Date("2024-11-10T19:15:00Z"),
          runtime: 88,
          metadataSource: "sonarr",
        },
        {
          seasonNumber: 2010,
          episodeNumber: 24,
          name: "Schmale Schultern",
          aired: new Date("2010-09-12T18:15:00Z"),
          runtime: 88,
          metadataSource: "sonarr",
        },
      ],
    };

    const matches = matchSonarrEpisodes(
      show,
      [
        makeItem({ title: "Tatort: Grauroter Morgen" }),
        makeItem({ title: "Schmale-Schultern", url_video: "https://cdn.ard.example/schmale.mp4" }),
      ],
      300,
      10
    );
    expect(matches.map((m) => `${m.episode.seasonNumber}:${m.episode.episodeNumber}`)).toEqual([
      "2024:12",
      "2010:24",
    ]);
  });

  it("matches explicit programme bindings S2019E01->S08E01 and double-episode E02-E03 without coordinate leak", () => {
    const single = matchSonarrEpisodes(programmeShow, [programmeItem], 60, 10);
    expect(single).toHaveLength(1);
    expect(single[0].episode.seasonNumber).toBe(8);
    expect(single[0].episode.episodeNumber).toBe(1);

    // Changed registered programme must NOT leak into ordinary matching
    const altered = { ...programmeItem, title: "Different Title (S08/E01)" };
    expect(matchSonarrEpisodes(programmeShow, [altered], 60, 10)).toEqual([]);

    // Paired double-episode binding
    const paired = matchSonarrEpisodes(pairedProgrammeShow, [pairedProgrammeItem], 60, 10);
    expect(paired).toHaveLength(1);
    expect(paired[0].pairedEpisodes?.map((ep) => `${ep.seasonNumber}:${ep.episodeNumber}`)).toEqual(
      ["0:2", "0:3"]
    );
  });

  it("generalizes (1/6) and Teil 1 von 6 multi-part matching across ARD/ZDF/ORF/SRF/3sat/ARTE miniseries", () => {
    expect(parseMultiPartNotation("Die Spur (3/6)")).toEqual({ part: 3, total: 6 });
    expect(parseMultiPartNotation("Die Spur - Teil 2 von 6")).toEqual({ part: 2, total: 6 });

    const miniseries: TvdbData = {
      id: 55555,
      name: "Die Spur",
      germanName: "Die Spur",
      aliases: [],
      episodes: Array.from({ length: 6 }, (_, i) => ({
        seasonNumber: 1,
        episodeNumber: i + 1,
        name: `Episode ${i + 1}`,
        aired: new Date(`2025-01-0${i + 1}T19:15:00Z`),
        runtime: 45,
        metadataSource: "sonarr",
      })),
    };

    const matches = matchSonarrEpisodes(
      miniseries,
      [
        makeItem({
          channel: "ZDF",
          topic: "Die Spur",
          title: "Die Spur (1/6)",
          duration: 2700,
          url_website: "https://www.zdf.de/serien/die-spur/1",
        }),
        makeItem({
          channel: "BR",
          topic: "Die Spur",
          title: "Die Spur - Teil 4 von 6",
          duration: 2700,
          url_website: "https://www.ardmediathek.de/video/die-spur/4",
        }),
      ],
      300,
      10
    );
    expect(matches.map((m) => `S0${m.episode.seasonNumber}E0${m.episode.episodeNumber}`)).toEqual([
      "S01E01",
      "S01E04",
    ]);
  });

  it("does NOT silently drop genuine episodes whose title contains 'Trailer'", () => {
    const show: TvdbData = {
      id: 77777,
      name: "Kino-Serie",
      germanName: "Kino-Serie",
      aliases: [],
      episodes: [
        {
          seasonNumber: 1,
          episodeNumber: 3,
          name: "Der Trailer",
          aired: new Date("2025-03-01T19:15:00Z"),
          runtime: 45,
          metadataSource: "sonarr",
        },
      ],
    };

    const matches = matchSonarrEpisodes(
      show,
      [makeItem({ topic: "Kino-Serie", title: "Der Trailer", duration: 2700 })],
      300,
      10
    );
    expect(matches).toHaveLength(1);
    expect(matches[0].episode.episodeNumber).toBe(3);
  });

  it("prevents film remake misassignment via production year verification", async () => {
    const originalFilm: TmdbMovieData = {
      tmdbId: 1001,
      imdbId: "tt1001",
      title: "Der Klassiker",
      germanTitle: "Der Klassiker",
      aliases: [],
      runtime: 95,
      productionYear: 1978,
      releaseDate: "1978-05-01",
    };

    const results = await matchMovieItems(
      [
        makeItem({ topic: "Kino", title: "Der Klassiker (1978)", duration: 5700 }),
        makeItem({ topic: "Kino", title: "Der Klassiker (2023)", duration: 5700 }),
      ],
      originalFilm,
      300
    );
    const verified = results.filter((r) => r.identityVerified);
    expect(verified).toHaveLength(1);
    expect(verified[0].item.title).toBe("Der Klassiker (1978)");
  });

  it("matches bundled Feuer & Flamme (mediaId: 2 -> TVDB 329324) and Doctor Who (LowerThan) via applyRulesetFilters (R3.1a)", async () => {
    const feuerShow: TvdbData = {
      id: 329324,
      name: "Feuer & Flamme",
      germanName: "Feuer & Flamme",
      aliases: [],
      episodes: [
        {
          seasonNumber: 8,
          episodeNumber: 3,
          name: "Großeinsatz im Hafen",
          aired: new Date("2025-01-15T19:15:00Z"),
          runtime: 44,
          metadataSource: "sonarr",
        },
      ],
    };
    const doctorShow: TvdbData = {
      id: 76107,
      name: "Doctor Who",
      germanName: "Doctor Who",
      aliases: [],
      episodes: [
        {
          seasonNumber: 1,
          episodeNumber: 2,
          name: "Das Ende der Welt",
          aired: new Date("2005-04-02T19:00:00Z"),
          runtime: 25,
          metadataSource: "sonarr",
        },
      ],
    };
    getBaseSeriesMetadataMock.mockImplementation(async (tvdbId: number) => {
      if (tvdbId === 329324) return feuerShow;
      if (tvdbId === 76107) return doctorShow;
      return null;
    });

    // Unfiltered RSS-style Stage-3 lookup (tvdbData omitted, filterTvdbId = null):
    // Must resolve TVDB 329324 (not internal row ID 2!) and match the bundled S/E regex.
    const feuerResult = await applyRulesetFilters([
      makeItem({
        channel: "WDR",
        topic: "feuer & flamme",
        title: "Einsatz am Bahnhof (S08 /E03)",
        duration: 2640, // 44 min (>35 min filter)
      }),
    ]);
    expect(getBaseSeriesMetadataMock).toHaveBeenCalledWith(329324, undefined);
    expect(getBaseSeriesMetadataMock).not.toHaveBeenCalledWith(2, undefined);
    expect(feuerResult.matchedEpisodes).toHaveLength(1);
    expect(feuerResult.matchedEpisodes[0].tvdbId).toBe(329324);
    expect(feuerResult.matchedEpisodes[0].episode.seasonNumber).toBe(8);
    expect(feuerResult.matchedEpisodes[0].episode.episodeNumber).toBe(3);

    // Doctor Who bundled ruleset with legacy "LowerThan": "30" matches 25-min classic episode (TVDB 76107)
    // and rejects a 35-min clip from TVDB 76107.
    const doctorResult = await applyRulesetFilters([
      makeItem({
        channel: "ARD",
        topic: "Doctor Who",
        title: "Das Ende der Welt (S01/E02)",
        duration: 1500, // 25 min -> within (15, 30)
      }),
      makeItem({
        channel: "ARD",
        topic: "Doctor Who",
        title: "Das Ende der Welt Langfassung (S01/E02)",
        duration: 2100, // 35 min -> rejected by LowerThan 30
        url_video: "https://cdn.ard.example/dw-long.mp4",
      }),
    ]);
    expect(doctorResult.matchedEpisodes).toHaveLength(1);
    expect(doctorResult.matchedEpisodes[0].tvdbId).toBe(76107);
    expect(doctorResult.matchedEpisodes[0].episode.episodeNumber).toBe(2);
    expect(doctorResult.unmatchedItems).toHaveLength(1);
  });

  it("applies *60 only to duration filters and cleanly separates ItemTitleExact vs ItemTitleIncludes (R3.1a)", () => {
    const item = makeItem({
      duration: 960, // 16 min
      size: 1500,
      filmlisteTimestamp: 1_700_000_000,
    });

    // size & timestamp compare numerically without multiplying by 60
    expect(
      filterMatches(item, { attribute: "size", type: MatchType.GreaterThan, value: 1000 })
    ).toBe(true);
    expect(
      filterMatches(item, { attribute: "size", type: MatchType.GreaterThan, value: 2000 })
    ).toBe(false);
    expect(
      filterMatches(item, {
        attribute: "timestamp",
        type: MatchType.LessThan,
        value: 1_700_001_000,
      })
    ).toBe(true);
    expect(
      filterMatches(item, {
        attribute: "timestamp",
        type: MatchType.GreaterThan,
        value: 1_700_001_000,
      })
    ).toBe(false);

    // duration still converts minutes -> seconds, and legacy LowerThan works directly
    expect(
      filterMatches(item, { attribute: "duration", type: MatchType.GreaterThan, value: 15 })
    ).toBe(true);
    expect(
      filterMatches(item, { attribute: "duration", type: "LowerThan" as MatchType, value: 20 })
    ).toBe(true);
    expect(
      filterMatches(item, { attribute: "duration", type: "LowerThan" as MatchType, value: 10 })
    ).toBe(false);

    // ItemTitleExact rejects substring/prefix-wrapped titles that ItemTitleIncludes accepts
    const episodes = [
      {
        seasonNumber: 1,
        episodeNumber: 1,
        name: "Der Schatten im Moor",
        aired: new Date("2025-01-01T19:00:00Z"),
        runtime: 45,
      },
      {
        seasonNumber: 1,
        episodeNumber: 2,
        name: "Rot",
        aired: new Date("2025-01-08T19:00:00Z"),
        runtime: 45,
      },
    ];
    expect(
      matchRulesetEpisodeByTitle("Der Schatten im Moor Teil 1", episodes, "fuzzy", 0.7, "exact")
    ).toBeNull();
    expect(
      matchRulesetEpisodeByTitle(
        "Der Schatten im Moor Teil 1",
        episodes,
        "strict",
        0.85,
        "includes"
      )?.episodeNumber
    ).toBe(1);
    expect(
      matchRulesetEpisodeByTitle("Der Schatten im Moor", episodes, "strict", 0.85, "exact")
        ?.episodeNumber
    ).toBe(1);
    // Token-boundary protection: "Rot" must not falsely match inside "Grauroter Morgen"
    expect(
      matchRulesetEpisodeByTitle("Grauroter Morgen", episodes, "strict", 0.85, "includes")
    ).toBeNull();
  });
});
