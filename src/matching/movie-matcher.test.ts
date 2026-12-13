import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResultItem, TmdbMovieData } from "@/types";

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn().mockResolvedValue(null),
}));

import { matchMovieItems, movieSourceTitle } from "@/matching/pipeline";
import { getSetting } from "@/lib/settings";
import { withDecisionDiagnostics } from "@/lib/decision-diagnostics-runtime";

beforeEach(() => vi.mocked(getSetting).mockResolvedValue(null));

it("explains canonical year/runtime rejection separately from a plausible source candidate", async () => {
  const { result, report } = await withDecisionDiagnostics(() =>
    matchMovieItems(
      [
        { ...makeItem(2700, "year"), title: "Documentary (2020)" },
        makeItem(5400, "long"),
        { ...makeItem(2700, "unrelated"), title: "Foreign film", topic: "Foreign" },
        makeItem(2700, "verified"),
      ],
      movie,
      300
    )
  );
  expect(result.filter((match) => match.identityVerified)).toHaveLength(1);
  for (const reason of [
    "year_conflict",
    "runtime_outside_tolerance",
    "alias_conflict",
    "identity_verified",
  ])
    expect(report.events.some((event) => event.reason === reason)).toBe(true);
  expect(JSON.stringify(report)).not.toMatch(/Documentary|Foreign|example\.com|tt0000028/);
});

const movie: TmdbMovieData = {
  tmdbId: 28,
  imdbId: "tt0000028",
  title: "Documentary",
  germanTitle: "Documentary",
  runtime: 45,
  releaseDate: "2026-07-12",
};

function makeItem(duration: number, id: string): ApiResultItem {
  return {
    channel: "ARD",
    topic: "Documentary",
    title: "Documentary",
    description: "",
    filmlisteTimestamp: 1_700_000_000,
    duration,
    size: 1_000_000,
    url_website: `https://example.com/${id}`,
    url_video: `https://example.com/${id}.mp4`,
    url_video_low: "",
    url_video_hd: "",
  };
}

describe("matchMovieItems – minimum duration", () => {
  it("compares durations in seconds at the configured boundary", async () => {
    const matches = await matchMovieItems(
      [makeItem(2699, "short"), makeItem(2700, "boundary")],
      movie,
      2700
    );

    expect(matches.map((match) => match.item.url_video)).toEqual([
      "https://example.com/boundary.mp4",
    ]);
  });

  it("does not filter by duration when the setting is zero", async () => {
    const matches = await matchMovieItems([makeItem(120, "short")], movie, 0);

    expect(matches).toHaveLength(1);
  });
});

describe("matchMovieItems – HLS eligibility", () => {
  it("accepts HLS-only films independently of the obsolete transport flag", async () => {
    const hlsOnly = {
      ...makeItem(2700, "hls-only"),
      url_video: "https://example.com/hls-only.m3u8",
    };

    expect(await matchMovieItems([hlsOnly], movie, 0, false)).toHaveLength(1);
    expect(await matchMovieItems([hlsOnly], movie, 0, true)).toHaveLength(1);
  });
});

describe("source candidates are not canonical movie proof", () => {
  it.each([
    [2024, true],
    [2028, true],
    [2023, false],
    [2029, false],
  ])(
    "uses the configurable year boundary directly against canonical metadata: %s",
    async (year, verified) => {
      vi.mocked(getSetting).mockImplementation(async (key) =>
        key === "matching.movie.yearTolerance" ? "2" : null
      );
      const [match] = await matchMovieItems(
        [{ ...makeItem(2700, "configured-year"), title: `Documentary (${year})` }],
        movie,
        300
      );
      expect(match.identityVerified).toBe(verified);
    }
  );
  it.each(["0", "6", "2.5", "invalid", ""])(
    "does not silently default malformed stored year policy: %s",
    async (value) => {
      vi.mocked(getSetting).mockImplementation(async (key) =>
        key === "matching.movie.yearTolerance" ? value : null
      );
      await expect(
        matchMovieItems([makeItem(2700, "configured-year")], movie, 300)
      ).rejects.toThrow("Invalid stored setting");
    }
  );
  it.each([
    [4859, false],
    [4860, true],
    [5400, true],
    [5940, true],
    [5941, false],
  ])(
    "verifies a 90-minute film with inclusive ±10%% runtime: %s seconds -> %s",
    async (seconds, verified) => {
      const [match] = await matchMovieItems(
        [makeItem(seconds as number, "runtime")],
        { ...movie, runtime: 90 },
        300
      );
      expect(match.identityVerified).toBe(verified);
    }
  );
  it("uses the configured runtime tolerance instead of a fixed threshold", async () => {
    vi.mocked(getSetting).mockImplementation(async (key) =>
      key === "matching.movie.tolerancePercent" ? "5" : null
    );
    const [match] = await matchMovieItems(
      [makeItem(4860, "runtime")],
      { ...movie, runtime: 90 },
      300
    );
    expect(match.identityVerified).toBe(false);
  });
  it.each([2025, 2026, 2027])("verifies an exact source title within ±1 year: %s", async (year) => {
    const [match] = await matchMovieItems(
      [{ ...makeItem(2700, "year"), title: `Documentary (${year}) (mit Untertitel)` }],
      movie,
      300
    );
    expect(match.identityVerified).toBe(true);
    expect(match.item.title).toBe(`Documentary (${year}) (mit Untertitel)`);
  });
  it.each([2024, 2028])(
    "retains a source beyond the year tolerance as an unverified candidate: %s",
    async (year) => {
      const [match] = await matchMovieItems(
        [{ ...makeItem(2700, "year"), title: `Documentary (${year})` }],
        movie,
        300
      );
      expect(match.identityVerified).toBe(false);
    }
  );
  it("does not invent runtime proof from an exact title", async () => {
    const [match] = await matchMovieItems(
      [makeItem(2700, "unknown")],
      { ...movie, runtime: null },
      300
    );
    expect(match.identityVerified).toBe(false);
  });
  it("keeps an exact title as an unverified candidate, including a different source year", async () => {
    const source = { ...makeItem(2700, "remake"), title: "Documentary (1998)" };
    const [match] = await matchMovieItems([source], movie, 2700);
    expect(match.item).toEqual(source);
    expect(match.identityVerified).toBe(false);
  });
  it("permits a qualified short film only with full title, source year and minute/second agreement", async () => {
    const shortMovie = { ...movie, runtime: 10, productionYear: 2026 };
    const source = { ...makeItem(600, "short"), title: "Documentary (2026)" };
    expect(await matchMovieItems([source], shortMovie, 2700)).toHaveLength(1);
    expect(
      await matchMovieItems([{ ...source, title: "Documentary" }], shortMovie, 2700)
    ).toHaveLength(0);
    expect(await matchMovieItems([{ ...source, duration: 10 }], shortMovie, 2700)).toHaveLength(0);
    expect(await matchMovieItems([source], { ...shortMovie, runtime: null }, 2700)).toHaveLength(0);
    expect(
      await matchMovieItems([{ ...source, title: "Documentary Trailer (2026)" }], shortMovie, 2700)
    ).toHaveLength(0);
  });
  it.each([0, -1, NaN, Infinity])(
    "does not treat invalid source duration %s as verified",
    async (duration) => {
      expect(await matchMovieItems([makeItem(duration, "invalid")], movie, 0)).toHaveLength(0);
    }
  );
  it("strips German broadcaster film-descriptor suffixes while preserving explicit year verification", async () => {
    expect(
      movieSourceTitle("Black Box - Gefährliche Wahrheit - Spielfilm, Frankreich/Belgien 2021")
    ).toEqual({ title: "Black Box - Gefährliche Wahrheit", year: 2021 });
    expect(movieSourceTitle("Black Box - Spielfilm, Deutschland 2022 (Audiodeskription)")).toEqual({
      title: "Black Box",
      year: 2022,
    });
    expect(movieSourceTitle("Der Schatten - Thriller, Frankreich/Belgien 2023")).toEqual({
      title: "Der Schatten",
      year: 2023,
    });
    // Bare broad genre words without a country qualifier must not strip real movie subtitles.
    expect(movieSourceTitle("Der Schatten - Drama")).toEqual({
      title: "Der Schatten - Drama",
      year: null,
    });

    const blackBox: TmdbMovieData = {
      tmdbId: 663260,
      imdbId: "tt10341034",
      title: "Boîte noire",
      germanTitle: "Black Box - Gefährliche Wahrheit",
      runtime: 130,
      productionYear: 2021,
      releaseDate: "2021-09-08",
    };
    const matches = await matchMovieItems(
      [
        {
          ...makeItem(7497, "3sat-exact"),
          channel: "3Sat",
          topic: "Spielfilm",
          title: "Black Box - Gefährliche Wahrheit - Spielfilm, Frankreich/Belgien 2021",
        },
        {
          ...makeItem(7497, "wrong-film"),
          channel: "3Sat",
          topic: "Spielfilm",
          title: "Black Box - Spielfilm, Deutschland 2022 (Audiodeskription)",
        },
      ],
      blackBox,
      300
    );
    const verified = matches.find((m) => m.item.url_video.endsWith("/3sat-exact.mp4"));
    const wrong = matches.find((m) => m.item.url_video.endsWith("/wrong-film.mp4"));
    expect(verified?.identityVerified).toBe(true);
    expect(wrong?.identityVerified ?? false).toBe(false);
  });
});
