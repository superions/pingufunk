import { describe, expect, it } from "vitest";
import { matchSonarrEpisodes, sonarrDurationCheck } from "@/matching/pipeline";
import { EpisodeType, type ApiResultItem, type TvdbData } from "@/types";
import { withDecisionDiagnostics } from "@/lib/decision-diagnostics-runtime";

const show: TvdbData = {
  id: 123,
  name: "Synthetic series",
  germanName: null,
  aliases: [],
  episodes: [
    {
      name: "Region: Missing episode",
      seasonNumber: 2,
      episodeNumber: 3,
      aired: new Date("2026-09-29T18:00:00Z"),
      runtime: 2,
      metadataSource: "sonarr",
    },
  ],
};
const item: ApiResultItem = {
  channel: "ARD",
  topic: "Synthetic series",
  title: "Synthetic series: Missing episode",
  description: "",
  filmlisteTimestamp: 1_795_000_000,
  duration: 120,
  size: 12345,
  url_video: "https://example.invalid/media.mp4",
  url_video_hd: "",
  url_video_low: "",
  url_website: "https://example.invalid/episode",
};

it("records real alias/coordinate/runtime causes without turning a score into evidence", async () => {
  const { result, report } = await withDecisionDiagnostics(async () =>
    matchSonarrEpisodes(
      show,
      [
        { ...item, topic: "Unrelated private series" },
        { ...item, title: "Missing episode (S01/E03)" },
        { ...item, duration: 200 },
        item,
      ],
      300,
      10
    )
  );
  expect(result).toHaveLength(1);
  for (const reason of [
    "alias_conflict",
    "coordinate_conflict",
    "runtime_outside_tolerance",
    "identity_verified",
  ])
    expect(report.events.some((event) => event.reason === reason)).toBe(true);
  expect(JSON.stringify(report)).not.toMatch(/Unrelated|Synthetic|example\.invalid/);
});

it.each([
  ["Concrete different title", "alias_conflict", "conflicting", 1],
  ["Episode 3", "identity_missing", "missing", 2],
])(
  "preserves the exact diagnostic when %s has no source identity",
  async (name, reason, evidence, count) => {
    const { result, report } = await withDecisionDiagnostics(async () =>
      matchSonarrEpisodes({ ...show, episodes: [{ ...show.episodes[0], name }] }, [item], 300, 10)
    );
    expect(result).toEqual([]);
    expect(report.events).toContainEqual({ stage: "identity", reason, evidence, count });
  }
);

describe("supplemental duration policy", () => {
  it.each([108, 120, 132])("accepts the inclusive short-episode boundary %s", (duration) => {
    expect(sonarrDurationCheck(duration, 120, 300, 10)).toEqual({
      accepted: true,
      expectedVerified: true,
    });
  });
  it.each([107.999, 132.001, 0, -1, NaN, Infinity])(
    "rejects outside/unknown duration %s",
    (duration) => {
      expect(sonarrDurationCheck(duration, 120, 300, 10).accepted).toBe(false);
    }
  );
  it("uses exact duration for zero tolerance and never calls unknown expectation verified", () => {
    expect(sonarrDurationCheck(120, 120, 300, 0).accepted).toBe(true);
    expect(sonarrDurationCheck(120.001, 120, 300, 0).accepted).toBe(false);
    expect(sonarrDurationCheck(300, null, 300, 10)).toEqual({
      accepted: true,
      expectedVerified: false,
    });
    expect(sonarrDurationCheck(120, null, 300, 10).accepted).toBe(false);
  });
});

describe("identity before duration/identity stamping", () => {
  it("distinguishes a stated production year from the first broadcast year for a unique title", () => {
    const target = {
      ...show,
      episodes: [
        {
          ...show.episodes[0],
          name: "Investigator - 47 - Missing episode",
          aired: new Date("2010-09-12T18:15:00Z"),
        },
      ],
    };
    const source = {
      ...item,
      title: "Missing episode (2009)",
      description: "Fernsehfilm Deutschland 2009 +++ Synthetic synopsis",
    };
    const match = (series: TvdbData, candidate: ApiResultItem) =>
      matchSonarrEpisodes(series, [candidate], 300, 10);

    expect(match(target, source)).toMatchObject([{ episode: target.episodes[0] }]);
    expect(match(target, { ...source, productionYear: 2009, description: "" })).toMatchObject([
      { episode: target.episodes[0] },
    ]);
    expect(match(target, { ...source, description: "Synthetic synopsis" })).toEqual([]);
    expect(
      match(target, {
        ...source,
        description: "Fernsehfilm Deutschland 2008 +++ Synthetic synopsis",
      })
    ).toEqual([]);
    expect(match(target, { ...source, topic: "Another series" })).toEqual([]);
    expect(match(target, { ...source, title: "Another episode (2009)" })).toEqual([]);
    expect(
      match({ ...target, episodes: [{ ...target.episodes[0], aired: null }] }, source)
    ).toEqual([]);
    expect(
      match(target, {
        ...source,
        title: "Missing episode (2011)",
        description: "Fernsehfilm Deutschland 2011 +++ Synthetic synopsis",
      })
    ).toEqual([]);
    expect(
      match(
        {
          ...target,
          episodes: [
            ...target.episodes,
            {
              ...target.episodes[0],
              episodeNumber: 4,
              aired: new Date("2012-01-01"),
              metadataSource: undefined,
            },
          ],
        },
        source
      )
    ).toEqual([]);
  });

  it("treats a word-internal hyphen as spacing without guessing an episode", () => {
    const target = {
      ...show,
      episodes: [{ ...show.episodes[0], name: "Investigator - 32 - Undercover-Camping" }],
    };
    const source = { ...item, title: "Undercover Camping" };
    const match = (series: TvdbData, candidate: ApiResultItem) =>
      matchSonarrEpisodes(series, [candidate], 300, 10);
    expect(match(target, source)).toMatchObject([
      { episode: { name: "Investigator - 32 - Undercover-Camping" } },
    ]);
    expect(
      match(
        { ...target, episodes: [...target.episodes, { ...target.episodes[0], episodeNumber: 4 }] },
        source
      )
    ).toEqual([]);
    expect(
      match(
        { ...target, episodes: [{ ...target.episodes[0], name: "Case 3-1" }] },
        { ...item, title: "Case 3 1" }
      )
    ).toEqual([]);
    expect(match(target, { ...source, topic: "Another series" })).toEqual([]);
  });
  it("uses verified complete source coordinates across localized titles without mutating metadata", () => {
    const base = {
      ...show,
      episodes: [{ ...show.episodes[0], name: "English episode title", metadataSource: undefined }],
      sonarrVerifiedCoordinates: ["2:3"],
    };
    const original = structuredClone(base);
    const source = { ...item, title: "Deutscher Quelltitel (S02/E03)" };
    expect(matchSonarrEpisodes(base, [source], 300, 10)).toMatchObject([
      { episode: { name: "English episode title", seasonNumber: 2, episodeNumber: 3 } },
    ]);
    expect(base).toEqual(original);
    expect(
      matchSonarrEpisodes(
        { ...base, episodes: [{ ...base.episodes[0], name: "IQ" }] },
        [source],
        300,
        10
      )
    ).toHaveLength(1);
    for (const override of [
      { topic: "Foreign series" },
      { title: "Deutscher Quelltitel" },
      { title: "Deutscher Quelltitel (S01/E03)" },
      { title: "Deutscher Quelltitel (S02/E04)" },
      { title: "Deutscher Quelltitel (S02/E03-E04)" },
      { title: "Deutscher Quelltitel S02E03 Staffel 2 Folge 4" },
      { title: "Deutscher Quelltitel S02E03/04" },
      { title: "Deutscher Quelltitel Staffel 2 Folge 3-5" },
      { title: "Deutscher Quelltitel S02E03 S03E03" },
      { title: "Deutscher Quelltitel Staffel 3 (S02/E03)" },
      { title: "Deutscher Quelltitel (2025) (S02/E03)" },
      { duration: 200 },
    ])
      expect(matchSonarrEpisodes(base, [{ ...source, ...override }], 300, 10)).toEqual([]);
    expect(matchSonarrEpisodes(base, [{ ...source, duration: 200 }], 300, 10)).toEqual([]);
    expect(
      matchSonarrEpisodes({ ...base, sonarrVerifiedCoordinates: [] }, [source], 300, 10)
    ).toEqual([]);
    expect(
      matchSonarrEpisodes({ ...base, sonarrBlockedCoordinates: ["2:3"] }, [source], 300, 10)
    ).toEqual([]);
    expect(
      matchSonarrEpisodes(
        { ...base, episodes: [{ ...base.episodes[0], runtime: null }] },
        [source],
        300,
        10
      )
    ).toEqual([]);
  });
  it("rejects out-of-tolerance duration candidates cleanly without manual runtime-override flags", () => {
    const pending = {
      ...show,
      episodes: [{ ...show.episodes[0], name: "TBA", runtime: 50, aired: new Date("2099-01-01") }],
    };
    const candidate = { ...item, title: "Source title (S02/E03)", duration: 3540 };
    expect(matchSonarrEpisodes(pending, [candidate], 300, 15)).toEqual([]);
    expect(matchSonarrEpisodes(pending, [{ ...candidate, duration: 3450 }], 300, 15)).toHaveLength(
      1
    );
  });
  it("never uses duration to select one of two same-title episodes", () => {
    const ambiguous = {
      ...show,
      episodes: [
        show.episodes[0],
        {
          ...show.episodes[0],
          episodeNumber: 4,
          runtime: 90,
        },
      ],
    };
    expect(matchSonarrEpisodes(ambiguous, [item], 300, 15)).toEqual([]);
  });
  it("requires supplemental coordinate verification for a preserved base TBA episode", () => {
    const base = {
      ...show,
      episodes: [{ ...show.episodes[0], name: "TBA", metadataSource: undefined }],
    };
    const source = { ...item, title: "Actual title (S02/E03)" };
    expect(matchSonarrEpisodes(base, [source], 300, 10)).toEqual([]);
    expect(
      matchSonarrEpisodes({ ...base, sonarrVerifiedCoordinates: ["2:3"] }, [source], 300, 10)
    ).toHaveLength(1);
    expect(
      matchSonarrEpisodes(
        { ...base, sonarrVerifiedCoordinates: ["2:3"] },
        [{ ...source, title: "TBA" }],
        300,
        10
      )
    ).toEqual([]);
  });
  it.each(["TBA", "TBD", "To be announced", "Episode 3", "Folge 3"])(
    "accepts %s only with explicit complete coordinates, series and runtime",
    (name) => {
      const placeholder = { ...show, episodes: [{ ...show.episodes[0], name }] };
      const source = { ...item, title: "Actual source title (S02/E03)" };
      expect(matchSonarrEpisodes(placeholder, [source], 300, 10)).toHaveLength(1);
      for (const override of [
        { topic: "Foreign series" },
        { title: "Actual source title (S01/E03)" },
        { title: "Actual source title (S02/E04)" },
        { title: "Actual source title" },
        { duration: 200 },
      ])
        expect(matchSonarrEpisodes(placeholder, [{ ...source, ...override }], 300, 10)).toEqual([]);
      expect(
        matchSonarrEpisodes(
          { ...placeholder, episodes: [{ ...placeholder.episodes[0], runtime: null }] },
          [source],
          300,
          10
        )
      ).toEqual([]);
      expect(
        matchSonarrEpisodes(
          { ...placeholder, sonarrBlockedCoordinates: ["2:3"] },
          [source],
          300,
          10
        )
      ).toEqual([]);
      const concrete = {
        ...placeholder,
        episodes: [{ ...placeholder.episodes[0], name: "Concrete translated title" }],
      };
      expect(matchSonarrEpisodes(concrete, [source], 300, 10)).toHaveLength(1);
      expect(
        matchSonarrEpisodes(concrete, [{ ...source, title: "Actual source title" }], 300, 10)
      ).toEqual([]);
    }
  );
  it("uses verified umlaut aliases and explicit coordinates for generic metadata titles", () => {
    const generic = {
      ...show,
      aliases: [{ name: "Synthetische Serie - Toedliches Schweigen", language: "und" }],
      episodes: [{ ...show.episodes[0], name: "Episode 3" }],
    };
    const source = {
      ...item,
      topic: "Synthetische Serie - Tödliches Schweigen",
      title: "Folge 3 | Synthetische Serie - Tödliches Schweigen (S02/E03)",
    };
    expect(matchSonarrEpisodes(generic, [source], 300, 10)).toHaveLength(1);
    for (const override of [
      { topic: "Foreign series" },
      { title: "Folge 3 (S01/E03)" },
      { duration: 200 },
      { title: "Folge 3" },
    ])
      expect(matchSonarrEpisodes(generic, [{ ...source, ...override }], 300, 10)).toEqual([]);
    expect(
      matchSonarrEpisodes(
        { ...generic, episodes: [{ ...generic.episodes[0], runtime: null }] },
        [source],
        300,
        10
      )
    ).toEqual([]);
  });
  it("resolves an ARTE fraction only from a complete unambiguous single-season Sonarr inventory", () => {
    const episodes = [1, 2, 3, 4].map((episodeNumber) => ({
      ...show.episodes[0],
      episodeNumber,
      name: `Episode ${episodeNumber}`,
    }));
    const verified = {
      ...item,
      title: "Synthetic series (3/4) - Translated episode title",
      topic: "Fernsehfilme und Serien - Serien",
      url_website: "https://www.arte.tv/de/videos/123456-003-A/",
      verifiedProviderItemId: { sourceModule: "arte", id: "123456-003-A" },
    };
    expect(matchSonarrEpisodes({ ...show, episodes }, [verified], 300, 10)).toMatchObject([
      { episode: { seasonNumber: 2, episodeNumber: 3 } },
    ]);
    for (const list of [
      episodes.slice(0, 3),
      [...episodes, { ...episodes[0], seasonNumber: 3 }],
      episodes.map((episode) => ({ ...episode, metadataSource: undefined })),
    ])
      expect(matchSonarrEpisodes({ ...show, episodes: list }, [verified], 300, 10)).toEqual([]);
    expect(
      matchSonarrEpisodes(
        { ...show, episodes },
        [{ ...verified, verifiedProviderItemId: undefined }],
        300,
        10
      )
    ).toEqual([]);
    expect(
      matchSonarrEpisodes(
        { ...show, episodes, sonarrBlockedCoordinates: ["2:3"] },
        [verified],
        300,
        10
      )
    ).toEqual([]);
  });
  it("requires adapter proof and verified series prefix for a shared ARTE topic", () => {
    const candidate = {
      ...item,
      topic: "Fernsehfilme und Serien - Serien",
      url_website: "https://www.arte.tv/de/videos/123456-001-A/",
      audioLanguage: "de",
    };
    expect(matchSonarrEpisodes(show, [candidate], 300, 10)).toEqual([]);
    expect(
      matchSonarrEpisodes(
        show,
        [{ ...candidate, verifiedProviderItemId: { sourceModule: "arte", id: "123456-001-A" } }],
        300,
        10
      )
    ).toHaveLength(1);
    expect(
      matchSonarrEpisodes(
        show,
        [
          {
            ...candidate,
            title: "Foreign series: Missing episode",
            verifiedProviderItemId: { sourceModule: "arte", id: "123456-001-A" },
          },
        ],
        300,
        10
      )
    ).toEqual([]);
  });
  it("accepts an exact title or verified-series prefix with a long-enough last segment", () => {
    expect(matchSonarrEpisodes(show, [item], 300, 10)).toMatchObject([
      { tvdbId: 123, episode: { seasonNumber: 2, episodeNumber: 3 } },
    ]);
    expect(
      matchSonarrEpisodes(show, [{ ...item, title: "Region: Missing episode" }], 300, 10)
    ).toHaveLength(1);
  });
  it.each([
    { topic: "Foreign series" },
    { title: "Foreign series: Missing episode" },
    { title: "Synthetic series: Missing episode (2025)" },
    { title: "Synthetic series: Missing episode (S01/E03)" },
    { title: "Synthetic series: Missing episode (S02/E04)" },
    { title: "Synthetic series: Missing episode Trailer" },
    { title: "Synthetic series: Missing episode (klare Sprache)" },
    { duration: NaN },
    { duration: 0 },
    { url_video: "https://example.invalid/video.mpd" },
    { url_video: "https://example.invalid/episode" },
    { url_video: "file:///private/media.mp4" },
    { url_video: "https://user:secret@example.invalid/media.mp4" },
  ])("rejects an unsafe candidate %j", (override) => {
    expect(matchSonarrEpisodes(show, [{ ...item, ...override }], 300, 10)).toEqual([]);
  });
  it("removes disallowed non-media renditions individually and does not mutate the candidate", () => {
    const candidate = { ...item, url_video_hd: "https://example.invalid/video.mpd" };
    expect(matchSonarrEpisodes(show, [candidate], 300, 10)[0].item.url_video_hd).toBe("");
    expect(candidate.url_video_hd).toContain("mpd");
  });
  it("accepts valid HLS .m3u8 streams unconditionally while rejecting credential-bearing or non-media URLs", () => {
    const candidate = { ...item, url_video: "https://example.invalid/video.m3u8" };
    const matched = matchSonarrEpisodes(show, [candidate], 300, 10);
    expect(matched).toHaveLength(1);
    expect(matched[0].item.url_video).toBe(candidate.url_video);
    expect(
      matchSonarrEpisodes(
        show,
        [{ ...candidate, url_video: "https://user:secret@example.invalid/video.m3u8" }],
        300,
        10
      )
    ).toEqual([]);
    expect(
      matchSonarrEpisodes(show, [{ ...candidate, url_video: "javascript:alert(1)" }], 300, 10)
    ).toEqual([]);
  });

  it("keeps accessibility variants subject to the existing language-evidence policy", () => {
    const accessible = { ...item, title: "Synthetic series: Missing episode (klare Sprache)" };
    expect(matchSonarrEpisodes(show, [accessible], 300, 10)).toEqual([]);
    expect(
      matchSonarrEpisodes(show, [{ ...accessible, audioLanguage: "deu" }], 300, 10)
    ).toHaveLength(1);
  });
  it("rejects conflicting and ambiguous coordinates rather than choosing a newest episode", () => {
    expect(
      matchSonarrEpisodes({ ...show, sonarrBlockedCoordinates: ["2:3"] }, [item], 300, 10)
    ).toEqual([]);
    expect(
      matchSonarrEpisodes(
        { ...show, episodes: [...show.episodes, { ...show.episodes[0], episodeNumber: 4 }] },
        [item],
        300,
        10
      )
    ).toEqual([]);
  });
});

describe("S2.1 strictly intra-season runtime inference and S2.2 alternateNames matching", () => {
  const mkEpisode = (
    seasonNumber: number,
    episodeNumber: number,
    name: string,
    runtime: number | null,
    extras: Partial<TvdbData["episodes"][number]> = {}
  ): TvdbData["episodes"][number] => ({
    name,
    seasonNumber,
    episodeNumber,
    aired: new Date(`2026-09-${String(10 + episodeNumber).padStart(2, "0")}T18:00:00Z`),
    runtime,
    metadataSource: "sonarr",
    ...extras,
  });

  it("infers runtime within a homogeneous season for runtime: null/0 episodes and rejects off-duration clips", () => {
    const homogeneous: TvdbData = {
      id: 83172,
      name: "Maria Wern",
      germanName: "Maria Wern",
      aliases: [{ name: "Maria Wern, Kripo Gotland", language: "deu" }],
      sonarrVerifiedCoordinates: ["10:1", "10:2", "10:3", "10:4"],
      episodes: [
        mkEpisode(10, 1, "English Ep 1", 87),
        mkEpisode(10, 2, "English Ep 2", 87),
        mkEpisode(10, 3, "English Ep 3", null),
        mkEpisode(10, 4, "English Ep 4", 0),
      ],
    };

    const e03Candidate: ApiResultItem = {
      ...item,
      topic: "Maria Wern, Kripo Gotland",
      title: "Deutscher Episodentitel Drei (S10/E03)",
      duration: 88 * 60,
    };
    const e04Candidate: ApiResultItem = {
      ...item,
      topic: "Maria Wern, Kripo Gotland",
      title: "Deutscher Episodentitel Vier (S10/E04)",
      duration: 87 * 60,
    };
    const shortClipE03: ApiResultItem = {
      ...e03Candidate,
      duration: 44 * 60,
    };

    const matched = matchSonarrEpisodes(
      homogeneous,
      [e03Candidate, e04Candidate, shortClipE03],
      300,
      15
    );
    expect(
      matched.map((m) => [m.episode.seasonNumber, m.episode.episodeNumber, m.item.duration])
    ).toEqual([
      [10, 3, 88 * 60],
      [10, 4, 87 * 60],
    ]);
  });

  it("stays fail-closed for mixed-runtime seasons and never inherits runtime across seasons", () => {
    const mixedAndCrossSeason: TvdbData = {
      id: 83173,
      name: "Mixed Format Series",
      germanName: null,
      aliases: [],
      sonarrVerifiedCoordinates: ["1:1", "1:2", "1:3", "2:1"],
      episodes: [
        // Season 1 is mixed (44 min vs 88 min) -> no consistent runtime
        mkEpisode(1, 1, "Two-parter", 44),
        mkEpisode(1, 2, "Feature length", 88),
        mkEpisode(1, 3, "Unknown in mixed season", null),
        // Season 2 has zero known runtimes; must NOT inherit from a prior season
        mkEpisode(2, 1, "Unknown in season 2", null),
      ],
    };

    const singleConsistentPrevSeason: TvdbData = {
      ...mixedAndCrossSeason,
      sonarrVerifiedCoordinates: ["1:1", "2:1"],
      episodes: [mkEpisode(1, 1, "Season 1 Known", 87), mkEpisode(2, 1, "Season 2 Unknown", null)],
    };

    expect(
      matchSonarrEpisodes(
        mixedAndCrossSeason,
        [
          {
            ...item,
            topic: "Mixed Format Series",
            title: "Anderer Titel (S01/E03)",
            duration: 88 * 60,
          },
          {
            ...item,
            topic: "Mixed Format Series",
            title: "Anderer Titel (S02/E01)",
            duration: 88 * 60,
          },
        ],
        300,
        15
      )
    ).toEqual([]);

    expect(
      matchSonarrEpisodes(
        singleConsistentPrevSeason,
        [
          {
            ...item,
            topic: "Mixed Format Series",
            title: "Anderer Titel (S02/E01)",
            duration: 87 * 60,
          },
        ],
        300,
        15
      )
    ).toEqual([]);
  });

  it("keeps explicit positive episode runtime authoritative and preserves exact title matches for runtime: null", () => {
    const series: TvdbData = {
      id: 83174,
      name: "Explicit Runtime Series",
      germanName: null,
      aliases: [],
      sonarrVerifiedCoordinates: ["8:1", "10:1", "10:2", "10:3"],
      episodes: [
        mkEpisode(8, 1, "Short Episode", 44),
        mkEpisode(10, 1, "Regular One", 45),
        mkEpisode(10, 2, "Regular Two", 45),
        mkEpisode(10, 3, "Überlanges Finale", null),
      ],
    };

    // Explicit 44m episode must still reject an 88m movie-cut candidate
    expect(
      matchSonarrEpisodes(
        series,
        [
          {
            ...item,
            topic: "Explicit Runtime Series",
            title: "Film Cut (S08/E01)",
            duration: 88 * 60,
          },
        ],
        300,
        15
      )
    ).toEqual([]);

    // Exact title match on runtime: null episode must NOT be rejected by inferred 45m season runtime
    const finaleMatched = matchSonarrEpisodes(
      series,
      [
        {
          ...item,
          topic: "Explicit Runtime Series",
          title: "Explicit Runtime Series: Überlanges Finale",
          duration: 90 * 60,
        },
      ],
      300,
      15
    );
    expect(finaleMatched).toMatchObject([{ episode: { seasonNumber: 10, episodeNumber: 3 } }]);
  });

  it("matches episodes by both localized primary name and cross-language alternateNames while skipping placeholders", () => {
    const bilingual: TvdbData = {
      id: 83175,
      name: "Bilingual Series",
      germanName: "Zweisprachige Serie",
      aliases: [],
      episodeNameLanguage: "de",
      sonarrVerifiedCoordinates: ["10:1"],
      episodes: [
        mkEpisode(10, 1, "Blutsbande", 87, {
          nameLanguage: "de",
          alternateNames: ["Blood-bound", "Episode 1"],
          metadataSource: undefined,
        }),
      ],
    };

    const germanHit = matchSonarrEpisodes(
      bilingual,
      [{ ...item, topic: "Zweisprachige Serie", title: "Blutsbande", duration: 87 * 60 }],
      300,
      15
    );
    const englishHit = matchSonarrEpisodes(
      bilingual,
      [{ ...item, topic: "Bilingual Series", title: "Blood-bound", duration: 87 * 60 }],
      300,
      15
    );
    const placeholderMiss = matchSonarrEpisodes(
      bilingual,
      [{ ...item, topic: "Bilingual Series", title: "Episode 1", duration: 87 * 60 }],
      300,
      15
    );

    expect(germanHit).toMatchObject([{ episode: { seasonNumber: 10, episodeNumber: 1 } }]);
    expect(englishHit).toMatchObject([{ episode: { seasonNumber: 10, episodeNumber: 1 } }]);
    expect(placeholderMiss).toEqual([]);
  });

  it("rejects misnumbered broadcaster coordinates when the candidate title names another episode of the same show", async () => {
    const series: TvdbData = {
      id: 83199,
      name: "Krimi Nord",
      germanName: "Krimi Nord",
      aliases: [],
      sonarrVerifiedCoordinates: ["1:1"],
      episodes: [
        mkEpisode(1, 1, "Mord im Norden", 45),
        mkEpisode(1, 2, "Blutige Spur", 45, { metadataSource: undefined }),
      ],
    };

    // Broadcaster misnumbered S01E02 ("Blutige Spur") as (S01/E01): must fail closed with alias_conflict
    const { result, report } = await withDecisionDiagnostics(async () =>
      matchSonarrEpisodes(
        series,
        [{ ...item, topic: "Krimi Nord", title: "Blutige Spur (S01/E01)", duration: 45 * 60 }],
        300,
        10
      )
    );
    expect(result).toEqual([]);
    expect(report.events.some((event) => event.reason === "alias_conflict")).toBe(true);

    // Same show name as title with valid coordinates still matches S01E01 even if another episode shares the show name
    const pilotNamedAfterShow: TvdbData = {
      ...series,
      episodes: [
        mkEpisode(1, 1, "Mord im Norden", 45),
        mkEpisode(1, 2, "Krimi Nord", 45, { metadataSource: undefined }),
      ],
    };
    expect(
      matchSonarrEpisodes(
        pilotNamedAfterShow,
        [{ ...item, topic: "Krimi Nord", title: "Krimi Nord (S01/E01)", duration: 45 * 60 }],
        300,
        10
      )
    ).toHaveLength(1);

    // Generic part/episode markers ("Teil 1", "Folge 1") must NEVER cause false-positive rejection
    // even when another season's episode ends with ": Teil 1" or is titled "Teil 1".
    const multiPartSeries: TvdbData = {
      ...series,
      sonarrVerifiedCoordinates: ["1:1", "2:1"],
      episodes: [
        mkEpisode(1, 1, "Mord am Meer: Teil 1", 45, { metadataSource: undefined }),
        mkEpisode(2, 1, "Bloody Trail: Part 1", 45),
      ],
    };
    expect(
      matchSonarrEpisodes(
        multiPartSeries,
        [
          { ...item, topic: "Krimi Nord", title: "Teil 1 (S02/E01)", duration: 45 * 60 },
          { ...item, topic: "Krimi Nord", title: "Folge 1 (S02/E01)", duration: 45 * 60 },
        ],
        300,
        10
      )
    ).toHaveLength(2);
  });

  it("parses 1x02 / S01 E02 / S01 / E02 safely, avoids fabricating daily dates, and matches Stage-2 daily & double-episodes (Welle 1 P3)", async () => {
    const { generateTitle, parseEpisodeFromTitle } = await import("./release-title");

    // 1. Extended coordinate formats & strict negative guards against aspect ratios / resolutions
    expect(parseEpisodeFromTitle("Krimi 1x02 - Der Fall")).toMatchObject({
      season: 1,
      episodes: [2],
      episodeName: "Krimi - Der Fall",
    });
    expect(parseEpisodeFromTitle("Krimi 01x05-06 Doppel")).toMatchObject({
      season: 1,
      episodes: [5, 6],
    });
    expect(parseEpisodeFromTitle("Krimi S01 E02 - Der Fall")).toMatchObject({
      season: 1,
      episodes: [2],
    });
    expect(parseEpisodeFromTitle("Krimi (S01 / E02) - Der Fall")).toMatchObject({
      season: 1,
      episodes: [2],
    });
    expect(parseEpisodeFromTitle("Doku in 16x9 und 1920x1080")).toMatchObject({
      season: null,
      episodes: [],
    });
    expect(parseEpisodeFromTitle("Klassiker in 4x3")).toMatchObject({
      season: null,
      episodes: [],
    });
    expect(parseEpisodeFromTitle("Sendung Folge 1 (1/6)")).toMatchObject({
      season: null,
      episodes: [1],
    });
    expect(parseEpisodeFromTitle("Sendung S01E01 und 1x02")).toMatchObject({
      season: null,
      episodes: [],
    });
    // Cycle 1 P1.1 guards: hyphenated numeric titles must NOT turn single episodes into ranges;
    // hex `0x10` and mid-token `4x100m`/`1x02500` must NOT match.
    expect(parseEpisodeFromTitle("Show S01E01 - 2 Dinge")).toMatchObject({
      season: null,
      episodes: [],
    });
    expect(parseEpisodeFromTitle("Leichtathletik 4x100m Staffel")).toMatchObject({
      season: null,
      episodes: [],
    });
    expect(parseEpisodeFromTitle("Hexadezimal 0x10 erklärt")).toMatchObject({
      season: null,
      episodes: [],
    });
    expect(parseEpisodeFromTitle("Show 1x02500 Test")).toMatchObject({
      season: null,
      episodes: [],
    });
    expect(parseEpisodeFromTitle("Show S01E01 - E02 Doppelfolge")).toMatchObject({
      season: 1,
      episodes: [1, 2],
    });

    // 2. Daily title generation never fabricates today's date when episode.aired is null
    const undatedDailyTitle = generateTitle(
      {
        episode: {
          name: "Tagesausgabe",
          seasonNumber: 2026,
          episodeNumber: 12,
          aired: null,
          runtime: 30,
        },
        item,
        showName: "Magazin",
        matchedTitle: "Tagesausgabe",
        tvdbId: 42,
      },
      "1080p",
      EpisodeType.Daily
    );
    expect(undatedDailyTitle).toContain("S2026E12");
    expect(undatedDailyTitle).not.toContain(new Date().toISOString().split("T")[0]);

    // 3. Native Stage-2 daily airdate matching (DD.MM.YYYY & YYYY-MM-DD; conflicting dates rejected)
    const dailyShow: TvdbData = {
      id: 9100,
      name: "Kulturzeit",
      germanName: "Kulturzeit",
      aliases: [],
      seriesType: "daily",
      sonarrVerifiedCoordinates: ["2026:1", "2026:2"],
      episodes: [
        mkEpisode(2026, 1, "Sendung 1", 35, { aired: new Date("2026-06-15T00:00:00.000Z") }),
        mkEpisode(2026, 2, "Sendung 2", 35, { aired: new Date("2026-06-16T00:00:00.000Z") }),
      ],
    };
    const dailyMatched = matchSonarrEpisodes(
      dailyShow,
      [
        {
          ...item,
          topic: "Kulturzeit",
          title: "Kulturzeit vom 15.06.2026",
          duration: 35 * 60,
        },
        {
          ...item,
          topic: "Kulturzeit",
          title: "Kulturzeit 2026-06-16",
          duration: 35 * 60,
        },
        {
          ...item,
          topic: "Kulturzeit",
          title: "Kulturzeit 15.06.2026 vs 16.06.2026",
          duration: 35 * 60,
        },
      ],
      300,
      10
    );
    expect(dailyMatched.map((m) => m.episode.episodeNumber)).toEqual([1, 2]);

    // 4. Native Stage-2 consecutive multi-episode matching (`S01E01E02` / `1x01-02`) with combined runtime check
    const doubleEpShow: TvdbData = {
      id: 9101,
      name: "Nordkrimi",
      germanName: "Nordkrimi",
      aliases: [],
      sonarrVerifiedCoordinates: ["1:1", "1:2", "1:3"],
      episodes: [
        mkEpisode(1, 1, "Auftakt", 45),
        mkEpisode(1, 2, "Verfolgung", 45),
        mkEpisode(1, 3, "Finale", 45),
      ],
    };
    const doubleMatches = matchSonarrEpisodes(
      doubleEpShow,
      [
        // Valid 90-min double episode -> emits pairedEpisodes [ep1, ep2]
        { ...item, topic: "Nordkrimi", title: "Nordkrimi (S01E01E02)", duration: 90 * 60 },
        // Single-episode duration (45 min) for S01E01E02 must fail combined runtime check
        { ...item, topic: "Nordkrimi", title: "Nordkrimi (S01E01-E02)", duration: 45 * 60 },
        // Non-consecutive (S01E01E03) must not match
        { ...item, topic: "Nordkrimi", title: "Nordkrimi (S01E01E03)", duration: 90 * 60 },
        // Contradicting title belonging to episode 3 must fail closed
        { ...item, topic: "Nordkrimi", title: "Finale (S01E01E02)", duration: 90 * 60 },
      ],
      300,
      10
    );
    expect(doubleMatches).toHaveLength(1);
    expect(doubleMatches[0].pairedEpisodes?.map((ep) => ep.episodeNumber)).toEqual([1, 2]);

    // Cycle 1 P2.4: explainSeries stays aligned with live matching on double-episodes when querying episode 2
    const { explainSeries } = await import("./explain-series");
    const { DEFAULT_LANGUAGE_POLICY } = await import("@/lib/language-policy");
    const explainedEp2 = explainSeries(
      [
        { ...item, topic: "Nordkrimi", title: "Nordkrimi (S01E01E02)", duration: 90 * 60 },
        { ...item, topic: "Nordkrimi", title: "Nordkrimi (S01E01-E02)", duration: 45 * 60 },
      ],
      doubleEpShow,
      {
        season: 1,
        episode: 2,
        minDurationSeconds: 300,
        sonarrTolerance: 10,
        matchingStrategy: "fuzzy",
        matchingThreshold: 0.7,
        languagePolicy: DEFAULT_LANGUAGE_POLICY,
        ruleTopics: [],
        enrichmentByItem: new Map(),
      }
    );
    expect(explainedEp2[0]).toMatchObject({
      verdict: "matched",
      matching: { matched: true, matchedEpisode: "S01E01E02" },
    });
    expect(explainedEp2[1].verdict).toBe("rejected");
    expect(explainedEp2[1].rejectionReason).toContain("Doppelfolge");
  });

  it("matches Stage-2c anime episodes via Sonarr absoluteEpisodeNumber and stays fail-closed on fractions, missing runtime, gaps, or conflicts (W2.2)", async () => {
    const animeShow: TvdbData = {
      id: 94100,
      name: "Sternenreise",
      germanName: "Sternenreise",
      seriesType: "anime",
      aliases: [],
      sonarrVerifiedCoordinates: ["1:1", "2:1", "2:2", "2:3", "2:4", "3:1"],
      episodes: [
        mkEpisode(1, 1, "Aufbruch", 24, { absoluteEpisodeNumber: 1 }),
        // Explicit gap (e.g. recap special skipped): S02E01 has absoluteEpisodeNumber 42, not positional 2!
        mkEpisode(2, 1, "Der Sturm", 24, { absoluteEpisodeNumber: 42 }),
        mkEpisode(2, 2, "Das Ziel", 24, { absoluteEpisodeNumber: 43 }),
        // S02E03 lacks own runtime, but S02 is homogeneous (24 min) -> inferred runtime applies for coordinate matches,
        // while an exact concrete title match allows an overlength 48-min finale.
        mkEpisode(2, 3, "Episode 3", null, { absoluteEpisodeNumber: 44 }),
        mkEpisode(2, 4, "Das grosse Finale", null, { absoluteEpisodeNumber: 45 }),
        // S03E01 lacks own runtime AND has no homogeneous season siblings -> fail-closed without title match.
        mkEpisode(3, 1, "Episode 1", null, { absoluteEpisodeNumber: 60 }),
      ],
    };

    const hits = matchSonarrEpisodes(
      animeShow,
      [
        // Valid absolute episode match: "Folge 42" -> S02E01
        { ...item, topic: "Sternenreise", title: "Sternenreise Folge 42", duration: 24 * 60 },
        // Homogeneous season runtime inference: S02E03 (abs 44, runtime null) matches 24m but rejects 50m
        { ...item, topic: "Sternenreise", title: "Sternenreise Folge 44", duration: 24 * 60 },
        { ...item, topic: "Sternenreise", title: "Sternenreise Folge 44", duration: 50 * 60 },
        // Exact concrete title match on S02E04 (abs 45, runtime null) accepts overlength 48m finale
        {
          ...item,
          topic: "Sternenreise",
          title: "Sternenreise Folge 45: Das grosse Finale",
          duration: 48 * 60,
        },
        // Missing own AND inferred runtime with placeholder title (abs 60) -> must fail closed!
        { ...item, topic: "Sternenreise", title: "Sternenreise Folge 60", duration: 24 * 60 },
        // Seasonal fraction / multi-part notations and Folge 0 must NEVER match abs 1!
        { ...item, topic: "Sternenreise", title: "Sternenreise (1/12)", duration: 24 * 60 },
        { ...item, topic: "Sternenreise", title: "Sternenreise Folge 1 (1/12)", duration: 24 * 60 },
        {
          ...item,
          topic: "Sternenreise",
          title: "Sternenreise Folge 1 Teil 1 von 2",
          duration: 24 * 60,
        },
        { ...item, topic: "Sternenreise", title: "Sternenreise Folge 0", duration: 24 * 60 },
        // Missing absolute number 2 (even though positional index 2 exists!) -> must fail closed
        { ...item, topic: "Sternenreise", title: "Sternenreise Folge 2", duration: 24 * 60 },
        // Contradicting concrete title of another episode -> must fail closed
        {
          ...item,
          topic: "Sternenreise",
          title: "Folge 42: Das Ziel",
          duration: 24 * 60,
        },
        // Out-of-tolerance runtime -> must fail closed
        { ...item, topic: "Sternenreise", title: "Sternenreise Folge 43", duration: 50 * 60 },
      ],
      300,
      10
    );

    expect(hits.map((h) => h.episode.absoluteEpisodeNumber)).toEqual([42, 44, 45]);
    expect(hits[0].episode).toMatchObject({
      seasonNumber: 2,
      episodeNumber: 1,
      absoluteEpisodeNumber: 42,
    });

    // Duplicate absoluteEpisodeNumber must also fail closed
    const duplicateAbsShow: TvdbData = {
      ...animeShow,
      episodes: [
        mkEpisode(2, 1, "Der Sturm", 24, { absoluteEpisodeNumber: 42 }),
        mkEpisode(2, 2, "Das Ziel", 24, { absoluteEpisodeNumber: 42 }),
      ],
    };
    expect(
      matchSonarrEpisodes(
        duplicateAbsShow,
        [{ ...item, topic: "Sternenreise", title: "Sternenreise Folge 42", duration: 24 * 60 }],
        300,
        10
      )
    ).toEqual([]);

    // explainSeries reports cause-specific German diagnostics for Stage-2c anime candidates
    const { explainSeries } = await import("./explain-series");
    const { DEFAULT_LANGUAGE_POLICY } = await import("@/lib/language-policy");
    const explainOpts = {
      minDurationSeconds: 300,
      sonarrTolerance: 10,
      matchingStrategy: "fuzzy" as const,
      matchingThreshold: 0.7,
      languagePolicy: DEFAULT_LANGUAGE_POLICY,
      ruleTopics: [],
      enrichmentByItem: new Map(),
    };
    const explained = explainSeries(
      [
        { ...item, topic: "Sternenreise", title: "Sternenreise Folge 42", duration: 24 * 60 },
        { ...item, topic: "Sternenreise", title: "Sternenreise Folge 43", duration: 50 * 60 },
        { ...item, topic: "Sternenreise", title: "Sternenreise Folge 60", duration: 24 * 60 },
        { ...item, topic: "Sternenreise", title: "Sternenreise Folge 2", duration: 24 * 60 },
      ],
      animeShow,
      explainOpts
    );
    expect(explained[0]).toMatchObject({
      verdict: "matched",
      matching: { matched: true, matchedEpisode: "S02E01" },
    });
    expect(explained[1].rejectionReason).toContain("Laufzeit außerhalb Toleranz");
    expect(explained[2].rejectionReason).toContain("ohne Laufzeitangabe");
    expect(explained[3].rejectionReason).toContain("Absolute Episodennummer 2");

    const explainedDup = explainSeries(
      [{ ...item, topic: "Sternenreise", title: "Sternenreise Folge 42", duration: 24 * 60 }],
      duplicateAbsShow,
      explainOpts
    );
    expect(explainedDup[0].rejectionReason).toContain("Mehrdeutige absolute Episodennummer 42");
  });
});
