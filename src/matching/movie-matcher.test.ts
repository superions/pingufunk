import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResultItem, TmdbMovieData } from "@/types";

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn().mockResolvedValue(null),
}));

import { matchMovieItems, movieSourceTitle, resolveMovieTitleMatch } from "@/matching/pipeline";
import { explainMovie } from "@/matching/explain-movie";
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

    expect(await matchMovieItems([hlsOnly], movie, 0)).toHaveLength(1);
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

describe("O3.1 – fail-closed public-broadcaster and topic movie prefix matching", () => {
  const greenBorder: TmdbMovieData = {
    tmdbId: 1094556,
    imdbId: "tt27722543",
    title: "Zielona granica",
    germanTitle: "Green Border",
    runtime: 152,
    productionYear: 2023,
    releaseDate: "2023-09-22",
  };

  const neverSayNeverAgain: TmdbMovieData = {
    tmdbId: 36670,
    imdbId: "tt0086006",
    title: "Never Say Never Again",
    germanTitle: "Sag niemals nie",
    runtime: 134,
    productionYear: 1983,
    releaseDate: "1983-10-07",
  };

  it.each([
    ["SommerKino im Ersten: Green Border (2023)", { title: "Green Border", year: 2023 }],
    ["sommerkino im ersten – Green Border", { title: "Green Border", year: null }],
    ["FilmMittwoch im Ersten - Der Schatten (2023)", { title: "Der Schatten", year: 2023 }],
    ["FilmDienstag im Ersten — Die Welle", { title: "Die Welle", year: null }],
    ["Fernsehfilm der Woche: Das Geheimnis (2022)", { title: "Das Geheimnis", year: 2022 }],
    ["Montagskino: Sag niemals nie (1983)", { title: "Sag niemals nie", year: 1983 }],
    ["Kino im Zweiten – Der Pianist (2002)", { title: "Der Pianist", year: 2002 }],
    ["arte-Kino: Anatomie eines Falls (2023)", { title: "Anatomie eines Falls", year: 2023 }],
    ["3sat-Film: Black Box (2021)", { title: "Black Box", year: 2021 }],
    ["Spielfilm: Der Pate (1972)", { title: "Der Pate", year: 1972 }],
    // Fail-closed: never strip when remainder would be empty or hyphen is intra-word.
    ["SommerKino im Ersten:", { title: "SommerKino im Ersten:", year: null }],
    ["SommerKino im Ersten: (2023)", { title: "SommerKino im Ersten:", year: 2023 }],
    ["Spielfilm -   ", { title: "Spielfilm -", year: null }],
    ["Spielfilm-Klassiker", { title: "Spielfilm-Klassiker", year: null }],
  ])("parses documented broadcaster film-series prefix: %s", (input, expected) => {
    expect(movieSourceTitle(input)).toEqual(expected);
  });

  it("verifies documented broadcaster-prefix and topic-prefix films identically in matchMovieItems and explainMovie", async () => {
    const sommerKinoItem: ApiResultItem = {
      ...makeItem(152 * 60, "green-border"),
      channel: "ARD",
      topic: "SommerKino im Ersten",
      title: "SommerKino im Ersten: Green Border (2023)",
    };
    const bondItem: ApiResultItem = {
      ...makeItem(134 * 60, "bond-exact"),
      channel: "ZDF",
      topic: "James Bond 007",
      title: "James Bond 007 - Sag niemals nie",
    };

    const [greenMatch] = await matchMovieItems([sommerKinoItem], greenBorder, 300);
    expect(greenMatch?.identityVerified).toBe(true);
    expect(greenMatch?.titleMatch).toBe("exact");

    const [greenExplained] = await explainMovie([sommerKinoItem], greenBorder, {
      minDurationSeconds: 300,
    });
    expect(greenExplained.verdict).toBe("matched");
    expect(greenExplained.rejectionStage).toBeNull();

    const [bondMatch] = await matchMovieItems([bondItem], neverSayNeverAgain, 300);
    expect(bondMatch?.identityVerified).toBe(true);
    expect(bondMatch?.titleMatch).toBe("exact");

    const [bondExplained] = await explainMovie([bondItem], neverSayNeverAgain, {
      minDurationSeconds: 300,
    });
    expect(bondExplained.verdict).toBe("matched");
    expect(bondExplained.rejectionStage).toBeNull();

    // Also verifies when the stripped remainder matches an explicit TMDB alias.
    const aliasOnlyMovie: TmdbMovieData = {
      ...neverSayNeverAgain,
      germanTitle: "Never Say Never Again",
      aliases: ["Sag niemals nie"],
    };
    const [aliasMatch] = await matchMovieItems([bondItem], aliasOnlyMovie, 300);
    expect(aliasMatch?.identityVerified).toBe(true);
  });

  it("fails closed on wrong duration, conflicting year, or non-exact remainder and reports exact conflict in explainMovie", async () => {
    const wrongDurationBond: ApiResultItem = {
      ...makeItem(90 * 60, "bond-wrong-duration"),
      channel: "ZDF",
      topic: "James Bond 007",
      title: "James Bond 007 - Sag niemals nie",
    };
    const conflictingYearBond: ApiResultItem = {
      ...makeItem(134 * 60, "bond-remake-year"),
      channel: "ZDF",
      topic: "James Bond 007",
      title: "James Bond 007 - Sag niemals nie (1965)",
    };
    const nonExactBond: ApiResultItem = {
      ...makeItem(134 * 60, "bond-making-of"),
      channel: "ZDF",
      topic: "James Bond 007",
      title: "James Bond 007 - Sag niemals nie (Making Of)",
    };
    const conflictingYearGreen: ApiResultItem = {
      ...makeItem(152 * 60, "green-wrong-year"),
      channel: "ARD",
      topic: "SommerKino im Ersten",
      title: "SommerKino im Ersten: Green Border (2019)",
    };
    const nonExactGreen: ApiResultItem = {
      ...makeItem(152 * 60, "green-non-exact"),
      channel: "ARD",
      topic: "SommerKino im Ersten",
      title: "SommerKino im Ersten: Green Border - Making Of (2023)",
    };

    const bondMatches = await matchMovieItems(
      [wrongDurationBond, conflictingYearBond, nonExactBond],
      neverSayNeverAgain,
      300
    );
    expect(bondMatches.every((m) => m.identityVerified === false)).toBe(true);

    const [explainedDuration, explainedYear, explainedNonExact] = await explainMovie(
      [wrongDurationBond, conflictingYearBond, nonExactBond],
      neverSayNeverAgain,
      { minDurationSeconds: 300 }
    );
    expect(explainedDuration.verdict).toBe("rejected");
    expect(explainedDuration.rejectionStage).toBe("matching");
    expect(explainedDuration.rejectionReason).toContain("Laufzeit außerhalb der Toleranz");

    expect(explainedYear.verdict).toBe("rejected");
    expect(explainedYear.rejectionStage).toBe("matching");
    expect(explainedYear.rejectionReason).toContain("Erscheinungsjahr weicht ab");

    expect(explainedNonExact.verdict).toBe("rejected");
    expect(explainedNonExact.rejectionStage).toBe("matching");
    expect(explainedNonExact.rejectionReason).toContain("Titel stimmt nicht ausreichend");

    const greenMatches = await matchMovieItems(
      [conflictingYearGreen, nonExactGreen],
      greenBorder,
      300
    );
    expect(greenMatches.every((m) => m.identityVerified === false)).toBe(true);

    const [explainedGreenYear, explainedGreenNonExact] = await explainMovie(
      [conflictingYearGreen, nonExactGreen],
      greenBorder,
      { minDurationSeconds: 300 }
    );
    expect(explainedGreenYear.rejectionReason).toContain("Erscheinungsjahr weicht ab");
    expect(explainedGreenNonExact.rejectionReason).toContain("Titel stimmt nicht ausreichend");
  });

  it.each([
    "James Bond 007 - Teil 1",
    "James Bond 007 - Folge 2",
    "James Bond 007: Episode 3",
    "James Bond 007 – Part II",
    "James Bond 007 - 1. Teil",
    "James Bond 007 - 2. Folge",
    "James Bond 007 - Erster Teil",
    "James Bond 007 - Ep.4",
    "James Bond 007: Spielfilm - Teil 1",
    "James Bond 007 - 01",
    "James Bond 007 - 2",
    "James Bond 007 - X",
  ])(
    "never accepts generic part/episode, numeric, or 1-char topic remainder as exact: %s",
    async (title) => {
      const poisonedNames = [
        "james bond 007",
        "teil 1",
        "folge 2",
        "episode 3",
        "part ii",
        "1. teil",
        "2. folge",
        "erster teil",
        "ep.4",
        "01",
        "2",
        "x",
      ];
      const resolution = resolveMovieTitleMatch(title, "James Bond 007", poisonedNames);
      expect(resolution.exact).toBe(false);
      expect(resolution.matchedBy).toBeNull();

      const item: ApiResultItem = {
        ...makeItem(134 * 60, "generic-remainder"),
        channel: "ZDF",
        topic: "James Bond 007",
        title,
      };
      const poisonedMovie: TmdbMovieData = {
        ...neverSayNeverAgain,
        aliases: [
          "James Bond 007",
          "Teil 1",
          "Folge 2",
          "Episode 3",
          "Part II",
          "1. Teil",
          "2. Folge",
          "Erster Teil",
          "Ep.4",
          "01",
          "2",
          "X",
        ],
      };
      const matches = await matchMovieItems([item], poisonedMovie, 300);
      expect(matches.every((m) => m.identityVerified === false && m.titleMatch !== "exact")).toBe(
        true
      );

      const [explained] = await explainMovie([item], poisonedMovie, { minDurationSeconds: 300 });
      expect(explained.verdict).toBe("rejected");
      expect(explained.rejectionStage).toBe("matching");
      expect(explained.rejectionReason).toContain("Titel stimmt nicht ausreichend");
    }
  );

  it("handles ÖR prefix inside/after topic, special-char topics, empty names, and custom tolerances in explainMovie without drift", async () => {
    // 1. ÖR prefix inside itemTopic & after itemTopic
    expect(
      resolveMovieTitleMatch(
        "Montagskino: James Bond 007 - Sag niemals nie (1983)",
        "Montagskino: James Bond 007",
        ["", "sag niemals nie"]
      )
    ).toMatchObject({ exact: true, matchedBy: "topic_prefix", source: { year: 1983 } });
    expect(
      resolveMovieTitleMatch(
        "James Bond 007: Spielfilm - Sag niemals nie (1983)",
        "James Bond 007",
        ["sag niemals nie"]
      )
    ).toMatchObject({ exact: true, matchedBy: "topic_prefix", source: { year: 1983 } });

    // 2. Regex-special-char, whitespace, and diacritic topics
    expect(
      resolveMovieTitleMatch("James Bond (007) - Sag niemals nie", "  James   Bond (007) ", [
        "sag niemals nie",
      ])
    ).toMatchObject({ exact: true, matchedBy: "topic_prefix" });
    expect(resolveMovieTitleMatch("C++: Green Border", "C++", ["green border"])).toMatchObject({
      exact: true,
      matchedBy: "topic_prefix",
    });
    expect(
      resolveMovieTitleMatch("Tatort: München – Der Fall", "Tatort: München", ["der fall"])
    ).toMatchObject({ exact: true, matchedBy: "topic_prefix" });

    // 3. Custom movieTolerance / movieYearTolerance forwarded cleanly to matchMovieItems (DB-free parity)
    const twoYearsDeltaItem: ApiResultItem = {
      ...makeItem(134 * 60, "year-delta-2"),
      channel: "ZDF",
      topic: "James Bond 007",
      title: "James Bond 007 - Sag niemals nie (1985)",
    };
    const [matchedWithYear2] = await explainMovie([twoYearsDeltaItem], neverSayNeverAgain, {
      minDurationSeconds: 300,
      movieYearTolerance: 2,
    });
    expect(matchedWithYear2.verdict).toBe("matched");

    const eightPercentOffItem: ApiResultItem = {
      ...makeItem(Math.round(134 * 60 * 0.92), "runtime-off-8pct"),
      channel: "ZDF",
      topic: "James Bond 007",
      title: "James Bond 007 - Sag niemals nie (1983)",
    };
    const [rejectedWithTol5] = await explainMovie([eightPercentOffItem], neverSayNeverAgain, {
      minDurationSeconds: 300,
      movieTolerance: 5,
    });
    expect(rejectedWithTol5.verdict).toBe("rejected");
    expect(rejectedWithTol5.rejectionReason).toContain("Laufzeit außerhalb der Toleranz");
    expect(rejectedWithTol5.rejectionReason).toContain("Toleranz 5 %");
  });
});

describe("sequel-conflict and plausible movie matching hardening", () => {
  const menInBlack1997: TmdbMovieData = {
    tmdbId: 607,
    imdbId: "tt0119654",
    title: "Men in Black",
    germanTitle: "Men in Black",
    aliases: ["MIB - Men in Black"],
    runtime: 98,
    productionYear: 1997,
    releaseDate: "1997-07-02",
  };

  const menInBlack3: TmdbMovieData = {
    tmdbId: 41154,
    imdbId: "tt1409024",
    title: "Men in Black 3",
    germanTitle: "Men in Black 3",
    aliases: ["Men in Black III"],
    runtime: 106,
    productionYear: 2012,
    releaseDate: "2012-05-23",
  };

  it.each([
    ["Men in Black 3", "Spielfilme", ["men in black"]],
    ["Men in Black II", "Spielfilme", ["men in black"]],
    ["Men in Black 2: Die Rückkehr", "Spielfilme", ["men in black"]],
    ["Men in Black 2 – Die Rückkehr", "Spielfilme", ["men in black 1"]],
    ["Men in Black 2 – Die Rückkehr", "Spielfilme", ["men in black teil 1"]],
    ["Der Pate – 2. Teil", "Spielfilme", ["der pate"]],
    ["ZDF-Kino: Men in Black 2 – Die Rückkehr", "Spielfilme", ["men in black"]],
    ["Men in Black 2 – Spezial", "Spielfilme", ["men in black 3 spezial"]],
    ["Men in Black 3", "Men in Black", ["men in black"]],
    ["2", "Men in Black", ["men in black"]],
    ["II", "Men in Black", ["men in black"]],
    ["1", "Men in Black 3", ["men in black 3"]],
    ["Men in Black", "Men in Black 3", ["men in black 3"]],
    ["Men in Black 3", "Spielfilme", ["men in black 2"]],
    ["Men in Black", "Spielfilme", ["men in black 3"]],
    [
      "Die Black Forest Unit hilft Menschen in Not",
      "Landesschau Baden-Württemberg",
      ["men in black"],
    ],
    ["Blackout · Wie sicher ist unser Stromnetz?", "Story", ["men in black"]],
    ["Black Box", "Spielfilm", ["black box gefaehrliche wahrheit"]],
  ])(
    "rejects sequel conflicts and weak single-word overlaps as non-plausible: %s",
    (title, topic, names) => {
      const res = resolveMovieTitleMatch(title, topic, names);
      expect(res.exact).toBe(false);
      expect(res.plausible).toBe(false);
    }
  );

  it.each([
    ["Men in Black 1", "Spielfilme", ["men in black"]],
    ["1", "Men in Black", ["men in black"]],
    ["Men in Black – Spezialausgabe", "Spielfilme", ["men in black"]],
    ["Men in Black 3 – Spezialausgabe", "Spielfilme", ["men in black 3"]],
    ["Terminator 2 – Tag der Abrechnung", "Spielfilme", ["terminator 2"]],
    ["Terminator 2", "Spielfilme", ["terminator 2 tag der abrechnung"]],
    ["Malcolm X – Director's Cut", "Spielfilme", ["malcolm x"]],
    ["Akte X – Der Film", "Spielfilme", ["akte x"]],
    ["Apollo 13 – Director's Cut", "Spielfilme", ["apollo 13"]],
    ["Ocean's 11 – Spezialausgabe", "Spielfilme", ["oceans 11"]],
    ["District 9 – Extended", "Spielfilme", ["district 9"]],
    ["Men in Black 3 – Spezialausgabe", "Men in Black 3", ["men in black 3"]],
    ["Der Film", "Men in Black 3", ["men in black 3"]],
    ["Der Film", "Malcolm X", ["malcolm x"]],
  ])(
    "preserves subtitled numbered/Roman titles and numbered topic matches as plausible: %s",
    (title, topic, names) => {
      expect(resolveMovieTitleMatch(title, topic, names)).toMatchObject({
        exact: false,
        plausible: true,
      });
    }
  );

  it("keeps exact matches for non-sequel numbers and handles productionYear: 0 without false year conflicts", async () => {
    expect(resolveMovieTitleMatch("Black 47", "Spielfilme", ["black 47"])).toMatchObject({
      exact: true,
      plausible: true,
    });
    const zeroYearMovie: TmdbMovieData = {
      ...menInBlack1997,
      productionYear: 0,
      releaseDate: "1997-07-02",
    };
    const [partial] = await matchMovieItems(
      [
        {
          ...makeItem(5880, "zero-year-partial"),
          channel: "ZDF",
          topic: "Spielfilme",
          title: "Men in Black – Spezialausgabe (1997)",
        },
      ],
      zeroYearMovie,
      300
    );
    expect(partial).toMatchObject({ titleMatch: "partial", identityVerified: false });
  });

  it("emits zero candidates for Men in Black (1997) against sequel, unrelated SWR clip, short review, or wrong-year partial", async () => {
    const candidates: ApiResultItem[] = [
      {
        ...makeItem(6085, "zdf-mib3"),
        channel: "ZDFneo",
        topic: "Spielfilme",
        title: "Men in Black 3",
      },
      {
        ...makeItem(6085, "zdf-mib3-ad"),
        channel: "ZDFneo",
        topic: "Spielfilme",
        title: "Men in Black 3 (Audiodeskription)",
      },
      {
        ...makeItem(554, "swr-black-forest"),
        channel: "SWR",
        topic: "Landesschau Baden-Württemberg",
        title: "Die Black Forest Unit hilft Menschen in Not",
      },
      {
        ...makeItem(124, "srf-kinostart"),
        channel: "SRF",
        topic: "Keine 3 Minuten",
        title: "Kinostart: «Men in Black»",
      },
      {
        ...makeItem(554, "short-review"),
        channel: "ZDF",
        topic: "Kultur",
        title: "Men in Black – Filmkritik",
      },
      {
        ...makeItem(5880, "wrong-year-partial"),
        channel: "ZDF",
        topic: "Spielfilme",
        title: "Men in Black – Special (2019)",
      },
    ];

    expect(await matchMovieItems(candidates, menInBlack1997, 300)).toEqual([]);

    // Meanwhile, Men in Black 3 (2012) still matches cleanly and verifies its own ZDFneo entry.
    const mib3Matches = await matchMovieItems(candidates, menInBlack3, 300);
    expect(mib3Matches).toHaveLength(2);
    expect(mib3Matches.every((m) => m.identityVerified === true && m.titleMatch === "exact")).toBe(
      true
    );

    // Full-length partial within tolerance & without year/sequel conflict remains unverified partial.
    const fullLengthPartial: ApiResultItem = {
      ...makeItem(5880, "special-edition"),
      channel: "ZDF",
      topic: "Spielfilme",
      title: "Men in Black – Spezialausgabe",
    };
    const [partial] = await matchMovieItems([fullLengthPartial], menInBlack1997, 300);
    expect(partial).toMatchObject({ titleMatch: "partial", identityVerified: false });
  });

  it("blocks Dune (2021) remake from ID-based Dune (1984) movie RSS, reads description production year, folds umlauts/diacritics/klare Sprache, and accepts 25fps PAL speedup (R3.2)", async () => {
    const { generateMatchedMovieRssItems } = await import("@/protocol/newznab");

    const dune1984: TmdbMovieData = {
      tmdbId: 841,
      imdbId: "tt0087182",
      title: "Dune",
      germanTitle: "Dune - Der Wüstenplanet",
      aliases: ["Dune"],
      runtime: 137,
      productionYear: 1984,
      releaseDate: "1984-12-14",
    };
    const dune2021Item: ApiResultItem = {
      ...makeItem(137 * 60, "dune-2021"),
      topic: "Spielfilm",
      title: "Dune (2021)",
    };
    const dune2021DescOnly: ApiResultItem = {
      ...makeItem(137 * 60, "dune-2021-desc"),
      topic: "Spielfilm",
      title: "Dune",
      description: "Spielfilm USA 2021 +++ Remake",
    };
    const duneMatches = await matchMovieItems([dune2021Item, dune2021DescOnly], dune1984, 300);
    expect(duneMatches.every((m) => m.identityVerified === false)).toBe(true);
    expect(duneMatches.every((m) => m.conflictReason === "year_conflict")).toBe(true);
    // Neither Dune (2021) remake may be emitted as generic RSS in an ID-based movie search for Dune (1984)!
    for (const match of duneMatches) {
      expect(generateMatchedMovieRssItems(match, dune1984, "best")).toEqual([]);
    }

    // Umlaut/ß/diacritic folding & accessibility suffixes: "Grosse Freiheit", "Amelie", "(klare Sprache)"
    const grosseFreiheit: TmdbMovieData = {
      tmdbId: 7771,
      imdbId: "tt14775784",
      title: "Große Freiheit",
      germanTitle: "Große Freiheit",
      runtime: 116,
      productionYear: 2021,
      releaseDate: "2021-11-18",
    };
    const [grosseMatch] = await matchMovieItems(
      [
        {
          ...makeItem(116 * 60, "grosse-klare"),
          topic: "Spielfilm",
          title: "Grosse Freiheit (2021) (klare Sprache)",
        },
      ],
      grosseFreiheit,
      300
    );
    expect(grosseMatch?.identityVerified).toBe(true);

    const amelie: TmdbMovieData = {
      tmdbId: 194,
      imdbId: "tt0211915",
      title: "Amélie",
      germanTitle: "Amélie",
      runtime: 122,
      productionYear: 2001,
      releaseDate: "2001-04-25",
    };
    const [amelieMatch] = await matchMovieItems(
      [
        {
          ...makeItem(122 * 60, "amelie-omdu"),
          topic: "arte-Kino",
          title: "arte-Kino: Amelie (2001) (OmdU)",
        },
      ],
      amelie,
      300
    );
    expect(amelieMatch?.identityVerified).toBe(true);

    // 45-min film at 25fps PAL speedup (43 min = 2580s) accepted even at tight 2% tolerance!
    const palMovie: TmdbMovieData = {
      tmdbId: 9090,
      imdbId: "tt0009090",
      title: "Kurzspielfilm",
      germanTitle: "Kurzspielfilm",
      runtime: 45,
      productionYear: 2024,
      releaseDate: "2024-05-01",
    };
    const [palMatch] = await matchMovieItems(
      [{ ...makeItem(43 * 60, "pal-43m"), topic: "Film", title: "Kurzspielfilm (2024)" }],
      palMovie,
      300,
      { tolerancePercent: 2 }
    );
    expect(palMatch?.identityVerified).toBe(true);
    // Out-of-bounds 39-min clip still fails at 2% tolerance
    const [tooShortPal] = await matchMovieItems(
      [{ ...makeItem(39 * 60, "pal-39m"), topic: "Film", title: "Kurzspielfilm (2024)" }],
      palMovie,
      300,
      { tolerancePercent: 2 }
    );
    expect(tooShortPal?.identityVerified).toBe(false);
    expect(tooShortPal?.conflictReason).toBe("runtime_outside_tolerance");
  });
});
