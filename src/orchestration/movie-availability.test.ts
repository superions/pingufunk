import { describe, expect, it } from "vitest";
import type { InventoryMovieSnapshot } from "@/inventory/types";
import type { ApiResultItem } from "@/types";
import type { EpisodeBadgeBuilder } from "./episode-availability";
import { buildMovieAvailabilitySearchTerms, evaluateMovieAvailability } from "./movie-availability";

const NOW = new Date("2026-12-26T12:00:00.000Z");

function makeMovie(overrides: Partial<InventoryMovieSnapshot> = {}): InventoryMovieSnapshot {
  return {
    tmdbId: 500,
    radarrId: 50,
    imdbId: "tt0000500",
    title: "Testfilm",
    originalTitle: "Test Film",
    aliases: [],
    year: 2024,
    runtimeMinutes: 90,
    status: "released",
    minimumAvailability: "released",
    monitored: true,
    hasFile: false,
    syncedAt: NOW,
    ...overrides,
  };
}

function makeItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "ZDF",
    topic: "Spielfilme",
    title: "Testfilm",
    description: "",
    filmlisteTimestamp: Math.floor(NOW.getTime() / 1000),
    duration: 5400,
    size: 1_500_000_000,
    url_website: "https://www.zdf.de/filme/testfilm",
    url_video: "https://cdn.example/zdf/testfilm.mp4",
    url_video_low: "",
    url_video_hd: "",
    ...overrides,
  };
}

function makeBadgeBuilder(
  states: ReadonlyMap<
    string,
    { unavailable?: boolean; adOrOvOnly?: boolean; availableUntil?: string | null; label?: string }
  >
): EpisodeBadgeBuilder {
  return (items) => {
    const badges = [];
    let hasStandard = false;
    let earliest: string | null = null;
    for (const item of items) {
      const url = item.url_video_hd || item.url_video || item.url_video_low || item.url_website;
      const meta = states.get(url);
      if (meta?.unavailable) continue;
      const adOrOvOnly = Boolean(meta?.adOrOvOnly);
      if (!adOrOvOnly) hasStandard = true;
      const until = meta?.availableUntil ?? null;
      if (until && (!earliest || Date.parse(until) < Date.parse(earliest))) earliest = until;
      badges.push({
        source: item.channel,
        sourceModule: item.sourceProviderId === "youtube" ? "youtube" : "zdf",
        resolution: "1080p",
        audioLanguage: "de",
        adOrOvOnly,
        availableUntil: until,
        label: meta?.label ?? `${item.channel} 1080p DE`,
        url,
      });
    }
    if (badges.length === 0) {
      return { status: "not_found", badges: [], earliestAvailableUntil: null };
    }
    return {
      status: hasStandard ? "available" : "ad_or_ov_only",
      badges,
      earliestAvailableUntil: earliest,
    };
  };
}

const DEFAULT_OPTIONS = { minDurationSeconds: 300, tolerancePercent: 10, yearTolerance: 1 };

describe("buildMovieAvailabilitySearchTerms", () => {
  it("deduplicates case-insensitively and caps at 4 terms", () => {
    expect(
      buildMovieAvailabilitySearchTerms("Die Töne", "die töne", [
        "En fanfare",
        "Alias 1",
        "Alias 2",
        "Alias 3",
      ])
    ).toEqual(["Die Töne", "En fanfare", "Alias 1", "Alias 2"]);
  });
});

describe("evaluateMovieAvailability", () => {
  it("classifies AD/OV-only verified films as ad_or_ov_only with expiry preserved", async () => {
    const adUrl = "https://cdn.example/zdf/testfilm-ad.mp4";
    const expiry = "2026-12-29T12:00:00.000Z";
    const result = await evaluateMovieAvailability(
      makeMovie(),
      [makeItem({ url_video: adUrl, title: "Testfilm (Audiodeskription)" })],
      makeBadgeBuilder(
        new Map([[adUrl, { adOrOvOnly: true, availableUntil: expiry, label: "ZDF 1080p nur AD" }]])
      ),
      DEFAULT_OPTIONS
    );
    expect(result).toMatchObject({
      status: "ad_or_ov_only",
      earliestAvailableUntil: expiry,
    });
    expect(result.sources).toHaveLength(1);
  });

  it("reports identity_unverified when year is missing or zero on an otherwise exact film", async () => {
    const badgeBuilder = makeBadgeBuilder(new Map());
    for (const year of [null, 0] as const) {
      const result = await evaluateMovieAvailability(
        makeMovie({ year }),
        [makeItem()],
        badgeBuilder,
        DEFAULT_OPTIONS
      );
      expect(result).toEqual({
        status: "match_blocked",
        blockReason: "identity_unverified",
        sources: [],
        earliestAvailableUntil: null,
      });
    }
  });

  it("reports runtime_mismatch (not runtime_missing) when runtime is missing/0 and candidate is below minDuration", async () => {
    const badgeBuilder = makeBadgeBuilder(new Map());
    for (const runtimeMinutes of [null, 0] as const) {
      const result = await evaluateMovieAvailability(
        makeMovie({ runtimeMinutes }),
        [makeItem({ duration: 120 })],
        badgeBuilder,
        DEFAULT_OPTIONS
      );
      expect(result).toEqual({
        status: "match_blocked",
        blockReason: "runtime_mismatch",
        sources: [],
        earliestAvailableUntil: null,
      });
    }
  });

  it("verifies YouTube bound movie items and ignores items bound to another tmdbId", async () => {
    const ytUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    const makeYoutubeItem = (targetId: number): ApiResultItem =>
      makeItem({
        channel: "YouTube",
        url_website: ytUrl,
        url_video: "",
        url_video_hd: "",
        url_video_low: "",
        sourceProviderId: "youtube",
        sourceRef: {
          version: 1,
          family: "youtube",
          videoId: "dQw4w9WgXcQ",
          channelId: "UC1234567890123456789012",
          playlistId: "PL1234567890123456",
          mappingRevision: "a".repeat(64),
          programme: { kind: "movie", targetId },
          originalTitle: "Testfilm",
          selection: {
            videoFormat: "137",
            audioFormat: "140",
            audioTrack: "de",
            language: "de",
            width: 1920,
            height: 1080,
            duration: 5400,
          },
        },
      });

    const matched = await evaluateMovieAvailability(
      makeMovie({ tmdbId: 500 }),
      [makeYoutubeItem(500)],
      makeBadgeBuilder(new Map()),
      DEFAULT_OPTIONS
    );
    expect(matched.status).toBe("available");

    const foreign = await evaluateMovieAvailability(
      makeMovie({ tmdbId: 500 }),
      [makeYoutubeItem(999)],
      makeBadgeBuilder(new Map()),
      DEFAULT_OPTIONS
    );
    expect(foreign.status).toBe("not_found");
  });

  it("handles mixed verified+blocked and unavailable+blocked candidate precedence cleanly", async () => {
    const goodUrl = "https://cdn.example/zdf/good.mp4";
    const blockedUrl = "https://cdn.example/zdf/remake-1990.mp4";
    const unavailUrl = "https://cdn.example/zdf/unavailable.mp4";

    const verifiedBeatsBlocked = await evaluateMovieAvailability(
      makeMovie({ year: 2024 }),
      [
        makeItem({ url_video: goodUrl, title: "Testfilm (2024)" }),
        makeItem({ url_video: blockedUrl, title: "Testfilm (1990)" }),
      ],
      makeBadgeBuilder(new Map()),
      DEFAULT_OPTIONS
    );
    expect(verifiedBeatsBlocked.status).toBe("available");
    expect(verifiedBeatsBlocked.sources.map((s) => s.url)).toEqual([goodUrl]);

    const unavailVerifiedFallsBackToLiveBlocked = await evaluateMovieAvailability(
      makeMovie({ year: 2024 }),
      [
        makeItem({ url_video: unavailUrl, title: "Testfilm (2024)" }),
        makeItem({ url_video: blockedUrl, title: "Testfilm (1990)" }),
      ],
      makeBadgeBuilder(new Map([[unavailUrl, { unavailable: true }]])),
      DEFAULT_OPTIONS
    );
    expect(unavailVerifiedFallsBackToLiveBlocked).toEqual({
      status: "match_blocked",
      blockReason: "year_conflict",
      sources: [],
      earliestAvailableUntil: null,
    });
  });
});
