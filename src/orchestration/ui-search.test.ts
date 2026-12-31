import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResultItem } from "@/types";
import type { StoredEnrichmentRow } from "@/sources/enrichment-store";

const {
  queryContentWindowMock,
  getCategoriesForTopicsMock,
  getConfiguredLanguagePolicyMock,
  getMinDurationSecondsMock,
  getStoredEnrichmentsMock,
  enrichSourceAudioMock,
  getMatchingRulesetsMock,
} = vi.hoisted(() => ({
  queryContentWindowMock: vi.fn(),
  getCategoriesForTopicsMock: vi.fn(async () => new Map()),
  getConfiguredLanguagePolicyMock: vi.fn(async () => ({
    includeOriginalVersion: false,
    includeAudioDescription: false,
    includeSignLanguage: false,
    includeClearSpeech: true,
    includeUnverifiedLegacy: true,
  })),
  getMinDurationSecondsMock: vi.fn(async () => 3600),
  getStoredEnrichmentsMock: vi.fn(async () => new Map<string, StoredEnrichmentRow>()),
  enrichSourceAudioMock: vi.fn(async () => new Map()),
  getMatchingRulesetsMock: vi.fn(() => []),
}));

vi.mock("@/metadata/category", () => ({
  getCategoriesForTopics: getCategoriesForTopicsMock,
}));

vi.mock("@/lib/settings", () => ({
  getConfiguredLanguagePolicy: getConfiguredLanguagePolicyMock,
  getMinDurationSeconds: getMinDurationSecondsMock,
  withSettingsSnapshot: async <T>(fn: () => Promise<T>) => fn(),
}));

vi.mock("@/orchestration/content-search", () => ({
  SEARCH_PROVIDER_IDS: ["mediathek", "srf", "youtube"] as const,
  queryContentWindow: queryContentWindowMock,
  contentProviderForItem: (item: ApiResultItem) => item.sourceProviderId ?? "mediathek",
}));

vi.mock("@/sources/registry", () => ({
  arteVideoId: () => null,
  enrichSourceAudio: enrichSourceAudioMock,
}));

vi.mock("@/matching/rulesets", () => ({
  getRulesetsForTopic: getMatchingRulesetsMock,
}));

vi.mock("@/sources/enrichment-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/sources/enrichment-store")>();
  return {
    ...actual,
    getStoredEnrichments: getStoredEnrichmentsMock,
  };
});

import { urlIdentityHash } from "@/sources/enrichment-store";
import { executeUiSearch, parseUiSearchParams } from "./ui-search";

function makeItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "ARD",
    topic: "Tatort",
    title: "Münster - Folge 1",
    description: "Krimi",
    filmlisteTimestamp: 1735948800,
    duration: 5400,
    size: 1_500_000_000,
    url_video: "https://cdn.ard.de/tatort.mp4",
    url_video_hd: "https://cdn.ard.de/tatort-hd.mp4",
    url_video_low: "",
    url_website: "https://www.ardmediathek.de/video/1",
    url_subtitle: "",
    geo: "DE-AT-CH",
    ...overrides,
  };
}

const fakeBuildNzb = () => ({
  nzbDownloads: { hd: "/api/newznab/fake_nzb_download?token=abc" },
  nzbFingerprints: { hd: "fp-hd" },
});

describe("ui-search (parseUiSearchParams & executeUiSearch, R6.3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getStoredEnrichmentsMock.mockResolvedValue(new Map());
    getCategoriesForTopicsMock.mockResolvedValue(new Map());
    getMinDurationSecondsMock.mockResolvedValue(3600);
    getMatchingRulesetsMock.mockReturnValue([]);
  });

  it("supports 1-char queries like 'M', validates bounds/sort/offset/provider/type, and rejects malformed params", () => {
    expect(parseUiSearchParams(new URLSearchParams("q="))).toEqual({
      ok: false,
      status: 200,
      error: "Suchbegriff erforderlich.",
    });
    expect(parseUiSearchParams(new URLSearchParams("q=M"))).toMatchObject({
      ok: true,
      params: { q: "M", limit: 50, offset: 0, sortBy: "date", sortOrder: "desc" },
    });
    expect(parseUiSearchParams(new URLSearchParams("q=tatort&limit=101"))).toEqual({
      ok: false,
      status: 400,
      error: "Ungültige Suchparameter.",
    });
    expect(parseUiSearchParams(new URLSearchParams("q=tatort&offset=999"))).toEqual({
      ok: false,
      status: 400,
      error: "Ungültige Suchparameter.",
    });
    expect(parseUiSearchParams(new URLSearchParams("q=tatort&sortBy=bogus"))).toEqual({
      ok: false,
      status: 400,
      error: "Ungültige Suchparameter.",
    });
    expect(parseUiSearchParams(new URLSearchParams("q=tatort&q=second"))).toEqual({
      ok: false,
      status: 400,
      error: "Ungültige Suchparameter.",
    });
    expect(parseUiSearchParams(new URLSearchParams("q=tatort&type=music"))).toEqual({
      ok: false,
      status: 400,
      error: "Ungültige Suchparameter.",
    });
    expect(parseUiSearchParams(new URLSearchParams("q=tatort&provider=netflix"))).toEqual({
      ok: false,
      status: 400,
      error: "Ungültige Suchparameter.",
    });
    expect(parseUiSearchParams(new URLSearchParams("q=tatort\x00bad"))).toEqual({
      ok: false,
      status: 400,
      error: "Ungültige Suchparameter.",
    });

    const parsed = parseUiSearchParams(
      new URLSearchParams(
        "q=Tatort&limit=25&offset=10&type=series&provider=srf&channel=SRF&sortBy=duration&sortOrder=asc"
      )
    );
    expect(parsed).toEqual({
      ok: true,
      params: {
        q: "Tatort",
        limit: 25,
        offset: 10,
        type: "series",
        provider: "srf",
        providerForm: true,
        channelFilter: "SRF",
        sortBy: "duration",
        sortOrder: "asc",
      },
    });
  });

  it("filters type=series genuinely (even without TMDB), exposes renditionDetails/geo, and supports sort + offset pagination", async () => {
    const episodic = makeItem({
      topic: "Krimi-Reihe",
      title: "Ermittler (S02/E03)",
      duration: 5400,
      url_video_hd: "https://cdn.ard.de/ep-hd.mp4",
      url_video: "https://cdn.ard.de/ep-sd.mp4",
      geo: "DE",
    });
    const featureFilm = makeItem({
      topic: "Spielfilm im Ersten",
      title: "Der einsame Berg",
      duration: 6300,
      url_video_hd: "https://cdn.ard.de/film-hd.mp4",
      url_video: "https://cdn.ard.de/film-sd.mp4",
      geo: "DE-AT-CH",
    });
    const shortDoc = makeItem({
      topic: "Wissen",
      title: "Kurzreportage",
      duration: 1800,
      url_video_hd: "https://cdn.ard.de/doc-hd.mp4",
      url_video: "https://cdn.ard.de/doc-sd.mp4",
    });

    getStoredEnrichmentsMock.mockResolvedValueOnce(
      new Map<string, StoredEnrichmentRow>([
        [
          urlIdentityHash("https://cdn.ard.de/ep-hd.mp4"),
          {
            urlHash: urlIdentityHash("https://cdn.ard.de/ep-hd.mp4"),
            sourceModule: "ard",
            audioLanguage: "de",
            subtitleLanguagesJson: '["de"]',
            originalVersion: false,
            audioDescription: false,
            signLanguage: false,
            clearSpeech: false,
            width: 1920,
            height: 1080,
            availableUntil: null,
            extraJson: null,
            status: "ok",
            enrichedAt: new Date(),
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        ],
      ])
    );
    queryContentWindowMock.mockResolvedValueOnce({
      items: [episodic, featureFilm, shortDoc],
      coverage: { sources: [{ providerId: "mediathek", state: "complete", count: 3 }] },
    });

    const seriesRes = await executeUiSearch(
      {
        q: "Test",
        limit: 1,
        offset: 0,
        type: "series",
        provider: null,
        providerForm: true,
        channelFilter: "",
        sortBy: "duration",
        sortOrder: "desc",
      },
      fakeBuildNzb
    );

    expect(seriesRes.status).toBe(200);
    // Feature-length non-episodic film is excluded when type=series; 2 series candidates remain, limit=1 returns the longest first
    expect(seriesRes.body.totalEligible).toBe(2);
    expect(seriesRes.body.seriesFilterHint).toMatch(/Heuristik/i);
    const rows = seriesRes.body.results as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      title: "Ermittler (S02/E03)",
      geo: "DE",
      renditionDetails: {
        hd: { label: "1080p HD (1920×1080)", width: 1920, height: 1080, resolution: "1080p" },
        sd: { label: "SD (Standard)" },
      },
    });
  });

  it("hydrates SourceEnrichment, drops unavailable items, filters channel while preserving facet, and reports partial/total failures", async () => {
    const futureDate = new Date(Date.now() + 86_400_000 * 7);
    const expiredDate = new Date(Date.now() - 86_400_000);

    const ardItem = makeItem({
      channel: "ARD",
      title: "ARD Folge",
      url_video_hd: "https://cdn.ard.de/ok-hd.mp4",
      url_video: "https://cdn.ard.de/ok.mp4",
      filmlisteTimestamp: 1735948800,
    });
    const zdfItem = makeItem({
      channel: "ZDF",
      title: "ZDF Folge",
      url_video_hd: "https://cdn.zdf.de/ok-hd.mp4",
      url_video: "https://cdn.zdf.de/ok.mp4",
      filmlisteTimestamp: 1736035200,
    });
    const goneItem = makeItem({
      channel: "ARD",
      title: "Verfallen",
      url_video_hd: "https://cdn.ard.de/gone-hd.mp4",
      url_video: "https://cdn.ard.de/gone.mp4",
    });

    const enrichedMap = new Map<string, StoredEnrichmentRow>([
      [
        urlIdentityHash("https://cdn.ard.de/ok-hd.mp4"),
        {
          urlHash: urlIdentityHash("https://cdn.ard.de/ok-hd.mp4"),
          sourceModule: "ard",
          audioLanguage: "de",
          subtitleLanguagesJson: '["de"]',
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          width: 1920,
          height: 1080,
          availableUntil: futureDate,
          extraJson: null,
          status: "ok",
          enrichedAt: new Date(),
          expiresAt: futureDate,
        },
      ],
      [
        urlIdentityHash("https://cdn.zdf.de/ok-hd.mp4"),
        {
          urlHash: urlIdentityHash("https://cdn.zdf.de/ok-hd.mp4"),
          sourceModule: "zdf",
          audioLanguage: "de",
          subtitleLanguagesJson: null,
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          width: 1280,
          height: 720,
          availableUntil: expiredDate,
          extraJson: null,
          status: "ok",
          enrichedAt: new Date(),
          expiresAt: futureDate,
        },
      ],
      [
        urlIdentityHash("https://cdn.ard.de/gone-hd.mp4"),
        {
          urlHash: urlIdentityHash("https://cdn.ard.de/gone-hd.mp4"),
          sourceModule: "ard",
          audioLanguage: null,
          subtitleLanguagesJson: null,
          originalVersion: false,
          audioDescription: false,
          signLanguage: false,
          clearSpeech: false,
          width: null,
          height: null,
          availableUntil: null,
          extraJson: null,
          status: "unavailable",
          enrichedAt: new Date(),
          expiresAt: futureDate,
        },
      ],
    ]);
    getStoredEnrichmentsMock.mockResolvedValueOnce(enrichedMap);
    queryContentWindowMock.mockResolvedValueOnce({
      items: [ardItem, zdfItem, goneItem],
      coverage: {
        sources: [
          { providerId: "mediathek", state: "complete", count: 3 },
          { providerId: "srf", state: "failed", count: 0 },
        ],
      },
    });

    const partialRes = await executeUiSearch(
      {
        q: "Tatort",
        limit: 50,
        offset: 0,
        type: "all",
        provider: null,
        providerForm: true,
        channelFilter: "ard",
        sortBy: "date",
        sortOrder: "desc",
      },
      fakeBuildNzb
    );
    expect(partialRes.status).toBe(200);
    expect(partialRes.body.channels).toEqual(["ARD", "ZDF"]);
    expect(partialRes.body.results).toHaveLength(1);
    expect((partialRes.body.results as Array<Record<string, unknown>>)[0]).toMatchObject({
      channel: "ARD",
      resolution: "1080p",
      availableUntil: futureDate.toISOString(),
      providerId: "mediathek",
    });
    expect(partialRes.body.errors).toEqual([
      { providerId: "srf", error: "Anbieter-Suche fehlgeschlagen." },
    ]);

    queryContentWindowMock.mockResolvedValueOnce({
      items: [],
      coverage: { sources: [{ providerId: "mediathek", state: "failed", count: 0 }] },
    });
    const failedRes = await executeUiSearch(
      {
        q: "Tatort",
        limit: 10,
        offset: 0,
        type: null,
        provider: null,
        providerForm: false,
        channelFilter: "",
        sortBy: "date",
        sortOrder: "desc",
      },
      fakeBuildNzb
    );
    expect(failedRes.status).toBe(502);
    expect(failedRes.body.error).toBe("Anbieter-Suche fehlgeschlagen.");
  });
});
