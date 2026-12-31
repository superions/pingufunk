import { describe, expect, it, vi } from "vitest";
import type { ApiResultItem, TvdbData, TmdbMovieData } from "@/types";
import { matchMovieItems, matchSonarrEpisodes, parseMultiPartNotation } from "./pipeline";

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn(async () => null),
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
});
