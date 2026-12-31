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
  getMinDurationSecondsMock: vi.fn(async () => 0),
  getStoredEnrichmentsMock: vi.fn(async () => new Map<string, StoredEnrichmentRow>()),
  enrichSourceAudioMock: vi.fn(async () => new Map()),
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
    ...overrides,
  };
}

const fakeBuildNzb = () => ({
  nzbDownloads: { hd: "/api/newznab/fake_nzb_download?token=abc" },
  nzbFingerprints: { hd: "fp-hd" },
});

describe("ui-search (parseUiSearchParams & executeUiSearch)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getStoredEnrichmentsMock.mockResolvedValue(new Map());
    getCategoriesForTopicsMock.mockResolvedValue(new Map());
    getMinDurationSecondsMock.mockResolvedValue(0);
  });

  it("validates query length, control chars, duplicate params, limit bounds, type, and provider", () => {
    expect(parseUiSearchParams(new URLSearchParams("q=a"))).toEqual({
      ok: false,
      status: 200,
      error: "Query too short",
    });
    expect(parseUiSearchParams(new URLSearchParams("q=tatort&limit=101"))).toEqual({
      ok: false,
      status: 400,
      error: "Invalid search parameters",
    });
    expect(parseUiSearchParams(new URLSearchParams("q=tatort&q=second"))).toEqual({
      ok: false,
      status: 400,
      error: "Invalid search parameters",
    });
    expect(parseUiSearchParams(new URLSearchParams("q=tatort&type=music"))).toEqual({
      ok: false,
      status: 400,
      error: "Invalid search parameters",
    });
    expect(parseUiSearchParams(new URLSearchParams("q=tatort&provider=netflix"))).toEqual({
      ok: false,
      status: 400,
      error: "Invalid search parameters",
    });
    expect(parseUiSearchParams(new URLSearchParams("q=tatort\x00bad"))).toEqual({
      ok: false,
      status: 400,
      error: "Invalid search parameters",
    });

    const parsed = parseUiSearchParams(
      new URLSearchParams("q=Tatort&limit=25&type=series&provider=srf&channel=SRF")
    );
    expect(parsed).toEqual({
      ok: true,
      params: {
        q: "Tatort",
        limit: 25,
        type: "series",
        provider: "srf",
        providerForm: true,
        channelFilter: "SRF",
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
        type: "all",
        provider: null,
        providerForm: true,
        channelFilter: "ard",
      },
      fakeBuildNzb
    );
    expect(partialRes.status).toBe(200);
    // Facet still lists both ARD and ZDF even though channelFilter narrows results to ARD; goneItem is dropped.
    expect(partialRes.body.channels).toEqual(["ARD", "ZDF"]);
    expect(partialRes.body.results).toHaveLength(1);
    expect((partialRes.body.results as Array<Record<string, unknown>>)[0]).toMatchObject({
      channel: "ARD",
      resolution: "1080p",
      availableUntil: futureDate.toISOString(),
      providerId: "mediathek",
    });
    expect(partialRes.body.errors).toEqual([
      { providerId: "srf", error: "Provider search failed" },
    ]);

    // Unfiltered search returns both ARD and ZDF and omits expired availableUntil on ZDF item.
    getStoredEnrichmentsMock.mockResolvedValueOnce(enrichedMap);
    queryContentWindowMock.mockResolvedValueOnce({
      items: [ardItem, zdfItem, goneItem],
      coverage: {
        sources: [{ providerId: "mediathek", state: "complete", count: 3 }],
      },
    });
    const unfilteredRes = await executeUiSearch(
      {
        q: "Tatort",
        limit: 50,
        type: "all",
        provider: null,
        providerForm: true,
        channelFilter: "",
      },
      fakeBuildNzb
    );
    expect(unfilteredRes.status).toBe(200);
    const unfilteredResults = unfilteredRes.body.results as Array<Record<string, unknown>>;
    expect(unfilteredResults).toHaveLength(2);
    const zdfOut = unfilteredResults.find((row) => row.channel === "ZDF");
    expect(zdfOut).toMatchObject({ channel: "ZDF", resolution: "720p" });
    expect(zdfOut?.availableUntil).toBeUndefined();

    // Total provider outage returns HTTP 502
    queryContentWindowMock.mockResolvedValueOnce({
      items: [],
      coverage: {
        sources: [{ providerId: "mediathek", state: "failed", count: 0 }],
      },
    });
    const failedRes = await executeUiSearch(
      {
        q: "Tatort",
        limit: 10,
        type: null,
        provider: null,
        providerForm: false,
        channelFilter: "",
      },
      fakeBuildNzb
    );
    expect(failedRes.status).toBe(502);
    expect(failedRes.body.error).toBe("Provider search failed");
  });

  it("filters classified movies out for type=series and classified TV shows out for type=movie while keeping unknown topics", async () => {
    const seriesItem = makeItem({
      channel: "ARD",
      topic: "Tatort",
      title: "Folge 1",
      duration: 5400,
      filmlisteTimestamp: 1735949000,
    });
    const movieItem = makeItem({
      channel: "ZDF",
      topic: "Der Vorname",
      title: "Spielfilm",
      duration: 5400,
      filmlisteTimestamp: 1735948900,
      url_video_hd: "https://cdn.zdf.de/film-hd.mp4",
      url_video: "https://cdn.zdf.de/film.mp4",
    });
    const unknownItem = makeItem({
      channel: "NDR",
      topic: "Nordmagazin",
      title: "Sendung",
      duration: 5400,
      filmlisteTimestamp: 1735948800,
      url_video_hd: "https://cdn.ndr.de/mag-hd.mp4",
      url_video: "https://cdn.ndr.de/mag.mp4",
    });

    getCategoriesForTopicsMock.mockResolvedValue(
      new Map([
        ["Tatort", "tv"],
        ["Der Vorname", "movie"],
        ["Nordmagazin", "unknown"],
      ])
    );

    queryContentWindowMock.mockResolvedValueOnce({
      items: [seriesItem, movieItem, unknownItem],
      coverage: { sources: [{ providerId: "mediathek", state: "complete", count: 3 }] },
    });
    const seriesRes = await executeUiSearch(
      {
        q: "Abend",
        limit: 50,
        type: "series",
        provider: null,
        providerForm: false,
        channelFilter: "",
      },
      fakeBuildNzb
    );
    expect(seriesRes.status).toBe(200);
    expect((seriesRes.body.results as Array<{ topic: string }>).map((r) => r.topic)).toEqual([
      "Tatort",
      "Nordmagazin",
    ]);
    expect(seriesRes.body.channels).toEqual(["ARD", "NDR"]);
    expect((seriesRes.body.coverage as { eligibleCount: number }).eligibleCount).toBe(2);

    queryContentWindowMock.mockResolvedValueOnce({
      items: [seriesItem, movieItem, unknownItem],
      coverage: { sources: [{ providerId: "mediathek", state: "complete", count: 3 }] },
    });
    const movieRes = await executeUiSearch(
      {
        q: "Abend",
        limit: 50,
        type: "movie",
        provider: null,
        providerForm: false,
        channelFilter: "",
      },
      fakeBuildNzb
    );
    expect(movieRes.status).toBe(200);
    expect((movieRes.body.results as Array<{ topic: string }>).map((r) => r.topic)).toEqual([
      "Der Vorname",
      "Nordmagazin",
    ]);
    expect(movieRes.body.channels).toEqual(["NDR", "ZDF"]);
  });
});
