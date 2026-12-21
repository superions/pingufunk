import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResultItem, TvdbData } from "@/types";
import { HttpRequestBudget } from "@/lib/fetch-retry";
import { DEFAULT_LANGUAGE_POLICY } from "@/lib/language-policy";
import { withDecisionDiagnostics } from "@/lib/decision-diagnostics-runtime";

const mocks = vi.hoisted(() => ({
  queryContent: vi.fn(),
  enrichTvCandidates: vi.fn(),
  enrichTvMatches: vi.fn(),
  ensureRulesetsLoaded: vi.fn(),
  getAllTopics: vi.fn(() => [] as string[]),
  getRulesetsForTopic: vi.fn(() => []),
  getRulesetsForTopicAndTvdbId: vi.fn(() => []),
  getOrGenerateRulesetForShow: vi.fn(async () => null),
}));

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn(async (key: string) => {
    if (key === "download.quality") return "720p";
    if (key === "matching.sonarr.tolerancePercent") return "10";
    return null;
  }),
  getMinDurationSeconds: vi.fn(async () => 300),
}));

vi.mock("@/orchestration/content-search", () => ({
  getConfiguredLanguagePolicy: vi.fn(async () => DEFAULT_LANGUAGE_POLICY),
  queryContent: mocks.queryContent,
  queryContentWindow: vi.fn(),
}));

vi.mock("@/sources/registry", () => ({
  enrichTvCandidates: mocks.enrichTvCandidates,
  enrichTvMatches: mocks.enrichTvMatches,
  enrichSourceAudio: vi.fn(async () => new Map()),
}));

vi.mock("@/matching/rulesets", () => ({
  ensureRulesetsLoaded: mocks.ensureRulesetsLoaded,
  getRulesetContext: () => "tv-search-test",
  getAllTopics: mocks.getAllTopics,
  getRulesetsForTopic: mocks.getRulesetsForTopic,
  getRulesetsForTopicAndTvdbId: mocks.getRulesetsForTopicAndTvdbId,
  getOrGenerateRulesetForShow: mocks.getOrGenerateRulesetForShow,
}));

vi.mock("@/catalogue/sync", () => ({
  onCatalogueSynced: vi.fn(),
}));

vi.mock("@/inventory/sync", () => ({
  onInventorySynced: vi.fn(),
}));

vi.mock("@/metadata", () => ({
  getBaseSeriesMetadata: vi.fn(async () => null),
  getBaseSeriesForRss: vi.fn(async () => null),
  resolveSeries: vi.fn(async () => null),
}));

import { clearTvSearchPageSnapshots, fetchSearchResultsById } from "./tv-search-orchestrator";
import {
  matchSonarrEpisodes,
  matchesNeutralCoordinatePlausibility,
  matchesUnknownTvCandidate,
} from "./pipeline";

function makeItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "ARD",
    topic: "Tatort",
    title: "Unbekannter Titel",
    description: "",
    duration: 5300,
    size: 1_200_000_000,
    filmlisteTimestamp: 1_797_800_000,
    url_website: "https://www.ardmediathek.de/video/tatort/1",
    url_video: "https://cdn.example.invalid/tatort-720.mp4",
    url_video_hd: "",
    url_video_low: "",
    audioLanguage: "de",
    ...overrides,
  };
}

const tatortShow: TvdbData = {
  id: 83214,
  name: "Tatort",
  germanName: "Tatort",
  aliases: [],
  episodes: [
    {
      seasonNumber: 1985,
      episodeNumber: 4,
      name: "Stoever - 03 - Irren ist tödlich",
      aired: new Date("1985-04-14T18:15:00Z"),
      runtime: 90,
      metadataSource: "sonarr",
    },
    {
      seasonNumber: 2026,
      episodeNumber: 28,
      name: "Murot - 15 - Murot und das Gespenst",
      aired: new Date("2026-12-18T19:15:00Z"),
      runtime: 90,
      metadataSource: "sonarr",
    },
  ],
};

describe("TV ID search neutral candidate scoping, pagination cache, and O(1) episode matching", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearTvSearchPageSnapshots();
    mocks.enrichTvMatches.mockImplementation(async (matches) => matches);
    mocks.enrichTvCandidates.mockImplementation(async (items) => items);
  });

  it("enforces strict topic ownership in matchesUnknownTvCandidate (excludes cross-show documentaries, preserves dedicated and shared topics)", () => {
    const ctx = { query: null, tvdbId: 83214, season: "1985", episode: null };
    expect(
      matchesUnknownTvCandidate(
        makeItem({ topic: "ZDFinfo Doku", title: "Tatort Weißes Haus: Der Watergate-Skandal" }),
        ctx,
        tatortShow
      )
    ).toBe(false);
    expect(
      matchesUnknownTvCandidate(
        makeItem({ topic: "Die Nordreportage", title: "Tatort Supermarkt – Detektive im Einsatz" }),
        ctx,
        tatortShow
      )
    ).toBe(false);
    expect(
      matchesUnknownTvCandidate(
        makeItem({ topic: "NACHTCAFÉ", title: "Tatort Familie" }),
        ctx,
        tatortShow
      )
    ).toBe(false);
    expect(
      matchesUnknownTvCandidate(
        makeItem({ topic: "Tatort", title: "Unbekannter Titel" }),
        ctx,
        tatortShow
      )
    ).toBe(true);
    expect(
      matchesUnknownTvCandidate(
        makeItem({
          topic: "Fernsehfilme und Serien - Serien",
          title: "Tatort - Unbekannter Titel",
        }),
        ctx,
        tatortShow
      )
    ).toBe(true);
  });

  it("filters contradicting years and short extras/clips from season neutral candidates while preserving mistitled full-length episodes", async () => {
    const ctx = { query: null, tvdbId: 83214, season: "1985", episode: null };
    const desired = [tatortShow.episodes[0]];

    expect(
      matchesNeutralCoordinatePlausibility(
        makeItem({ title: "Des anderen Last (2023)", duration: 5300 }),
        ctx,
        desired,
        300,
        10
      )
    ).toBe(false);
    expect(
      matchesNeutralCoordinatePlausibility(
        makeItem({ title: "Tatort-Jurist zum Fall", duration: 360 }),
        ctx,
        desired,
        300,
        10
      )
    ).toBe(false);
    expect(
      matchesNeutralCoordinatePlausibility(
        makeItem({ title: "Batic und Leitmayr sagen Servus", duration: 2666 }),
        ctx,
        desired,
        300,
        10
      )
    ).toBe(false);
    // Mistitled full-length episode (even with a 1984 production year) remains plausible.
    expect(
      matchesNeutralCoordinatePlausibility(
        makeItem({ title: "Unbekannter Krimi (1984)", duration: 5250 }),
        ctx,
        desired,
        300,
        10
      )
    ).toBe(true);
    // Mid-title numbers are not treated as contradicting release years.
    expect(
      matchesNeutralCoordinatePlausibility(
        makeItem({ title: "Reise ins Jahr 1999 zurück", duration: 5300 }),
        ctx,
        desired,
        300,
        10
      )
    ).toBe(true);

    // End-to-end season search: returns verified S1985E04 + plausible full-length neutral items
    // capped at 12, excludes wrong-topic docs, 2023 episodes, short clips, and AD duplicates.
    const extras = Array.from({ length: 20 }, (_, i) =>
      makeItem({
        topic: "Tatort",
        title: `Unbekannter Spielfilm ${i + 1}`,
        duration: 5300,
        url_video: `https://cdn.example.invalid/neutral-${i + 1}.mp4`,
      })
    );
    mocks.queryContent.mockResolvedValue([
      makeItem({
        topic: "Tatort",
        title: "Irren ist tödlich",
        duration: 5350,
        url_video: "https://cdn.example.invalid/s1985e04.mp4",
      }),
      makeItem({
        topic: "ZDFinfo Doku",
        title: "Tatort Weißes Haus",
        duration: 5300,
        url_video: "https://cdn.example.invalid/zdfinfo.mp4",
      }),
      makeItem({
        topic: "Tatort",
        title: "Des anderen Last (2023)",
        duration: 5300,
        url_video: "https://cdn.example.invalid/2023.mp4",
      }),
      makeItem({
        topic: "Tatort",
        title: "Tatort-Jurist Interview",
        duration: 420,
        url_video: "https://cdn.example.invalid/interview.mp4",
      }),
      makeItem({
        topic: "Tatort",
        title: "Unbekannter Spielfilm AD (Audiodeskription)",
        duration: 5300,
        url_video: "https://cdn.example.invalid/neutral-ad.mp4",
      }),
      ...extras,
    ]);

    const xml = await fetchSearchResultsById(tatortShow, ctx, 100, 0, new HttpRequestBudget(32));
    expect(xml).toContain("Tatort.S1985E04.");
    expect(xml).not.toContain("zdfinfo.mp4");
    expect(xml).not.toContain("2023.mp4");
    expect(xml).not.toContain("interview.mp4");
    expect(xml).not.toContain("neutral-ad.mp4");
    // Neutral candidates passed to enrichTvCandidates must be strictly capped at 12 (not 20).
    expect(mocks.enrichTvCandidates).toHaveBeenCalledTimes(1);
    expect(mocks.enrichTvCandidates.mock.calls[0][0]).toHaveLength(12);
    // getOrGenerateRulesetForShow is invoked at most once per search, never once per item.
    expect(mocks.getOrGenerateRulesetForShow).toHaveBeenCalledTimes(1);
  });

  it("skips neutral candidates when an exact episode search already has verified matches, but keeps them when 0 matches exist", async () => {
    mocks.queryContent.mockResolvedValue([
      makeItem({
        topic: "Tatort",
        title: "Murot und das Gespenst",
        duration: 5350,
        url_video: "https://cdn.example.invalid/murot.mp4",
      }),
      makeItem({
        topic: "Tatort",
        title: "Unbekannter Spielfilm",
        duration: 5300,
        url_video: "https://cdn.example.invalid/neutral.mp4",
      }),
    ]);

    // 1. Verified exact match for S2026E28 -> neutral items skipped completely.
    const matchedXml = await fetchSearchResultsById(
      tatortShow,
      { query: null, tvdbId: 83214, season: "2026", episode: "28" },
      100,
      0,
      new HttpRequestBudget(32)
    );
    expect(matchedXml).toContain("Tatort.S2026E28.");
    expect(matchedXml).not.toContain("neutral.mp4");
    expect(mocks.enrichTvCandidates).not.toHaveBeenCalled();

    // 2. No verified match for S1985E04 -> plausible neutral candidate still surfaced (neutral contract).
    mocks.queryContent.mockResolvedValue([
      makeItem({
        topic: "Tatort",
        title: "Abweichender Mediathek-Titel",
        duration: 5300,
        url_video: "https://cdn.example.invalid/mistitled.mp4",
      }),
    ]);
    const fallbackXml = await fetchSearchResultsById(
      tatortShow,
      { query: null, tvdbId: 83214, season: "1985", episode: "4" },
      100,
      0,
      new HttpRequestBudget(32)
    );
    expect(fallbackXml).toContain('total="1"');
    expect(fallbackXml).toContain("mistitled.mp4");
    expect(fallbackXml).not.toMatch(/name="(?:tvdbid|season|episode)"|S1985E04/);
  });

  it("serves offset > 0 pages from the 60s TV search snapshot without re-querying providers and invalidates on clearTvSearchPageSnapshots()", async () => {
    mocks.queryContent.mockResolvedValue([
      makeItem({
        topic: "Tatort",
        title: "Irren ist tödlich",
        duration: 5350,
        url_video: "https://cdn.example.invalid/s1985e04.mp4",
      }),
      makeItem({
        topic: "Tatort",
        title: "Unbekannter Titel A",
        duration: 5300,
        url_video: "https://cdn.example.invalid/neutral-a.mp4",
      }),
      makeItem({
        topic: "Tatort",
        title: "Unbekannter Titel B",
        duration: 5300,
        url_video: "https://cdn.example.invalid/neutral-b.mp4",
      }),
    ]);

    const ctx = { query: null, tvdbId: 83214, season: "1985", episode: null };
    const page0 = await fetchSearchResultsById(tatortShow, ctx, 2, 0, new HttpRequestBudget(32));
    expect(page0).toContain('offset="0" total="4"');
    const callsAfterPage0 = mocks.queryContent.mock.calls.length;

    const page1 = await fetchSearchResultsById(tatortShow, ctx, 2, 2, new HttpRequestBudget(32));
    expect(page1).toContain('offset="2" total="4"');
    expect(mocks.queryContent).toHaveBeenCalledTimes(callsAfterPage0);

    clearTvSearchPageSnapshots();
    await fetchSearchResultsById(tatortShow, ctx, 2, 2, new HttpRequestBudget(32));
    expect(mocks.queryContent.mock.calls.length).toBeGreaterThan(callsAfterPage0);
  });

  it("matches large 1,500-episode series in O(1) per candidate without event-loop stalls while preserving exact diagnostics", async () => {
    const bigShow: TvdbData = {
      id: 83214,
      name: "Tatort",
      germanName: "Tatort",
      aliases: [],
      episodes: Array.from({ length: 1500 }, (_, i) => ({
        seasonNumber: 1970 + Math.floor(i / 25),
        episodeNumber: (i % 25) + 1,
        name: `Kommissar - ${i + 1} - Einzigartiger Fall Nummer ${i + 1}`,
        aired: new Date(`${1970 + Math.floor(i / 25)}-06-15T18:15:00Z`),
        runtime: 90,
        metadataSource: "sonarr" as const,
      })),
    };
    const candidates: ApiResultItem[] = [
      makeItem({ title: "Einzigartiger Fall Nummer 1499", duration: 5350 }),
      ...Array.from({ length: 400 }, (_, i) =>
        makeItem({
          title: `Unpassender Beitrag ${i}`,
          duration: 5300,
          url_video: `https://cdn.example.invalid/unmatched-${i}.mp4`,
        })
      ),
    ];

    const startedAt = Date.now();
    const { result, report } = await withDecisionDiagnostics(async () =>
      matchSonarrEpisodes(bigShow, candidates, 300, 10, DEFAULT_LANGUAGE_POLICY, true, true)
    );
    const elapsedMs = Date.now() - startedAt;

    expect(result).toHaveLength(1);
    expect(result[0].episode.name).toContain("1499");
    expect(elapsedMs).toBeLessThan(250);
    expect(report.events).toContainEqual({
      stage: "identity",
      reason: "identity_verified",
      evidence: "proven",
      count: 1,
    });
  });
});
