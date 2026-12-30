import { describe, expect, it } from "vitest";
import { matchSonarrEpisodes, sonarrDurationCheck } from "@/matching/pipeline";
import type { ApiResultItem, TvdbData } from "@/types";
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
  it("uses verified complete source coordinates without mutating metadata and rejects contradicting concrete titles (R3.2)", async () => {
    const base = {
      ...show,
      episodes: [{ ...show.episodes[0], name: "English episode title", metadataSource: undefined }],
      sonarrVerifiedCoordinates: ["2:3"],
    };
    const original = structuredClone(base);
    const source = { ...item, title: "Synthetic series (S02/E03)" };
    expect(matchSonarrEpisodes(base, [source], 300, 10)).toMatchObject([
      { episode: { name: "English episode title", seasonNumber: 2, episodeNumber: 3 } },
    ]);
    expect(base).toEqual(original);
    // R3.2: Contradicting concrete titles must NOT be overridden by matching (S02/E03) + runtime.
    const conflictRun = await withDecisionDiagnostics(async () =>
      matchSonarrEpisodes(base, [{ ...item, title: "Deutscher Quelltitel (S02/E03)" }], 300, 10)
    );
    expect(conflictRun.result).toEqual([]);
    expect(conflictRun.report.events).toContainEqual(
      expect.objectContaining({ stage: "identity", reason: "alias_conflict" })
    );
    // Matching via R2.3 cross-language alternateNames succeeds cleanly.
    const bilingualBase = {
      ...base,
      episodes: [{ ...base.episodes[0], alternateNames: ["Deutscher Quelltitel"] }],
    };
    expect(
      matchSonarrEpisodes(
        bilingualBase,
        [{ ...item, title: "Deutscher Quelltitel (S02/E03)" }],
        300,
        10
      )
    ).toHaveLength(1);
    expect(
      matchSonarrEpisodes(
        { ...base, episodes: [{ ...base.episodes[0], name: "IQ" }] },
        [{ ...item, title: "Deutscher Quelltitel (S02/E03)" }],
        300,
        10
      )
    ).toHaveLength(1);
    for (const override of [
      { topic: "Foreign series" },
      { title: "Synthetic series" },
      { title: "Synthetic series (S01/E03)" },
      { title: "Synthetic series (S02/E04)" },
      { title: "Synthetic series (S02/E03-E04)" },
      { title: "Synthetic series S02E03 Staffel 2 Folge 4" },
      { title: "Synthetic series S02E03/04" },
      { title: "Synthetic series Staffel 2 Folge 3-5" },
      { title: "Synthetic series S02E03 S03E03" },
      { title: "Synthetic series Staffel 3 (S02/E03)" },
      { title: "Synthetic series (2025) (S02/E03)" },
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
      // R3.2: Concrete title contradiction rejects coordinate override; matching title or title-free coordinate matches.
      expect(matchSonarrEpisodes(concrete, [source], 300, 10)).toEqual([]);
      expect(
        matchSonarrEpisodes(concrete, [{ ...source, title: "Synthetic series (S02/E03)" }], 300, 10)
      ).toHaveLength(1);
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
        mkEpisode(10, 3, "Episode 3", null),
        mkEpisode(10, 4, "Episode 4", 0),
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

  it("matches consecutive S01E01E02 / S01E01-E02 multi-episodes directly in Stage 2 against combined runtime (R3.2)", () => {
    const multiShow: TvdbData = {
      id: 83176,
      name: "Doppelfolge",
      germanName: "Doppelfolge",
      aliases: [],
      sonarrVerifiedCoordinates: ["1:1", "1:2", "1:3"],
      episodes: [
        mkEpisode(1, 1, "Der Auftakt (Teil 1)", 45),
        mkEpisode(1, 2, "Der Auftakt (Teil 2)", 45),
        mkEpisode(1, 3, "Die Rückkehr", 45),
      ],
    };

    const doubleCompact: ApiResultItem = {
      ...item,
      topic: "Doppelfolge",
      title: "Der Auftakt S01E01E02",
      duration: 90 * 60,
    };
    const doubleRange: ApiResultItem = {
      ...item,
      topic: "Doppelfolge",
      title: "Doppelfolge (S01/E01-E02)",
      duration: 88 * 60,
    };
    const singleDurationMismatch: ApiResultItem = {
      ...doubleCompact,
      duration: 45 * 60,
    };

    const matched = matchSonarrEpisodes(
      multiShow,
      [doubleCompact, doubleRange, singleDurationMismatch],
      300,
      10
    );
    expect(matched).toHaveLength(2);
    expect(
      matched[0].pairedEpisodes?.map((ep) => `${ep.seasonNumber}:${ep.episodeNumber}`)
    ).toEqual(["1:1", "1:2"]);
    expect(
      matched[1].pairedEpisodes?.map((ep) => `${ep.seasonNumber}:${ep.episodeNumber}`)
    ).toEqual(["1:1", "1:2"]);
  });

  it("matches daily series natively in Stage 2 via German single-digit date and broadcastAt while guarding reruns (R3.2)", () => {
    const dailyShow: TvdbData = {
      id: 251351,
      name: "heute-show",
      germanName: "heute-show",
      aliases: [],
      seriesType: "daily",
      sonarrVerifiedCoordinates: ["2024:20", "2024:21"],
      episodes: [
        mkEpisode(2024, 20, "Folge 20", 30, { aired: new Date("2024-06-07T00:00:00.000Z") }),
        mkEpisode(2024, 21, "Sondersendung Europa", 30, {
          aired: new Date("2024-06-14T00:00:00.000Z"),
        }),
      ],
    };

    const byTitleDate: ApiResultItem = {
      ...item,
      topic: "heute-show",
      title: "heute-show vom 7.6.2024",
      duration: 30 * 60,
    };
    const byBroadcastAt: ApiResultItem = {
      ...item,
      topic: "heute-show",
      title: "heute-show",
      duration: 30 * 60,
      // 2024-06-07 22:30 CEST = 2024-06-07T20:30:00Z -> Europe/Berlin day 2024-06-07
      contentDates: { broadcastAt: Date.parse("2024-06-07T20:30:00Z") / 1000 },
    };
    const conflictingRerun: ApiResultItem = {
      ...item,
      topic: "heute-show",
      title: "heute-show: Jahresrückblick Spezial vom 14.6.2024",
      duration: 30 * 60,
    };

    const matched = matchSonarrEpisodes(
      dailyShow,
      [byTitleDate, byBroadcastAt, conflictingRerun],
      300,
      15
    );
    expect(matched).toHaveLength(2);
    expect(matched.every((m) => m.episode.episodeNumber === 20)).toBe(true);
  });

  it("tolerates a single double-length finale in buildSeasonConsistentRuntimes via trimmed median (R3.2)", () => {
    const withLongFinale: TvdbData = {
      id: 83177,
      name: "Staffelfinale Serie",
      germanName: "Staffelfinale Serie",
      aliases: [],
      sonarrVerifiedCoordinates: ["1:1", "1:2", "1:3", "1:4", "1:5", "1:6"],
      episodes: [
        mkEpisode(1, 1, "Episode 1", 45),
        mkEpisode(1, 2, "Episode 2", 45),
        mkEpisode(1, 3, "Episode 3", 44),
        mkEpisode(1, 4, "Episode 4", 46),
        mkEpisode(1, 5, "Überlanges Finale", 90),
        mkEpisode(1, 6, "Episode 6", null),
      ],
    };

    const ep6Ok: ApiResultItem = {
      ...item,
      topic: "Staffelfinale Serie",
      title: "Staffelfinale Serie (S01/E06)",
      duration: 45 * 60,
    };
    const ep6TooLong: ApiResultItem = {
      ...ep6Ok,
      duration: 90 * 60,
    };

    const matched = matchSonarrEpisodes(withLongFinale, [ep6Ok, ep6TooLong], 300, 15);
    expect(matched).toHaveLength(1);
    expect(matched[0].item.duration).toBe(45 * 60);
  });
});
