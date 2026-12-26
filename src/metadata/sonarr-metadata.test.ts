import { describe, expect, it } from "vitest";
import { mergeSonarrShow, type SonarrShow } from "./sonarr-metadata";
import type { TvdbData } from "@/types";

const makeSonarrShow = (episodes: SonarrShow["episodes"]): SonarrShow => ({
  series: {
    sonarrId: 42,
    tvdbId: 83172,
    title: "Maria Wern",
    monitored: true,
    tmdbId: 33804,
  },
  episodes,
});

describe("mergeSonarrShow language-aware merge and P19.1 conflict preservation (S2.2)", () => {
  it("merges localized TMDB de-DE and Sonarr English episode titles on exact airDay without mutating base cache", () => {
    const base: TvdbData = {
      id: 83172,
      name: "Maria Wern",
      germanName: "Maria Wern",
      aliases: [{ name: "Maria Wern, Kripo Gotland", language: "deu" }],
      episodeNameLanguage: "de",
      episodes: [
        {
          name: "Blutsbande",
          nameLanguage: "de",
          seasonNumber: 10,
          episodeNumber: 1,
          aired: new Date("2026-09-25T00:00:00Z"),
          runtime: null,
        },
      ],
    };
    const snapshotBefore = structuredClone(base);

    const merged = mergeSonarrShow(
      base,
      makeSonarrShow([
        {
          sonarrId: 1001,
          seriesId: 42,
          seasonNumber: 10,
          episodeNumber: 1,
          title: "Blood-bound",
          aired: new Date("2026-09-25T19:00:00Z"),
          airedDay: "2026-09-25",
          expectedRuntimeSeconds: 87 * 60,
          monitored: true,
          hasFile: false,
        },
      ])
    );

    // Base cached object must remain strictly immutable
    expect(base).toEqual(snapshotBefore);
    expect(merged).not.toBeNull();
    expect(merged?.sonarrBlockedCoordinates).toEqual([]);
    expect(merged?.sonarrVerifiedCoordinates).toEqual(["10:1"]);
    expect(merged?.episodes[0]).toMatchObject({
      name: "Blutsbande",
      alternateNames: ["Blood-bound"],
      runtime: 87,
    });
  });

  it("blocks coordinates on airDate conflict even for localized German base metadata (P19.1)", () => {
    const base: TvdbData = {
      id: 83172,
      name: "Maria Wern",
      germanName: "Maria Wern",
      aliases: [],
      episodeNameLanguage: "de",
      episodes: [
        {
          name: "Blutsbande",
          nameLanguage: "de",
          seasonNumber: 10,
          episodeNumber: 1,
          aired: new Date("2026-09-25T00:00:00Z"),
          runtime: 87,
        },
      ],
    };

    const merged = mergeSonarrShow(
      base,
      makeSonarrShow([
        {
          sonarrId: 1001,
          seriesId: 42,
          seasonNumber: 10,
          episodeNumber: 1,
          title: "Blood-bound",
          aired: new Date("2026-09-26T19:00:00Z"),
          airedDay: "2026-09-26",
          expectedRuntimeSeconds: 87 * 60,
          monitored: true,
          hasFile: false,
        },
      ])
    );

    expect(merged?.sonarrBlockedCoordinates).toEqual(["10:1"]);
    expect(merged?.episodes[0].alternateNames).toBeUndefined();
  });

  it("blocks coordinates on missing airDate or same-language title conflict (P19.1 fail-closed)", () => {
    const baseSameLang: TvdbData = {
      id: 83172,
      name: "Maria Wern",
      germanName: "Maria Wern",
      aliases: [],
      episodes: [
        {
          name: "Original Episode Title",
          seasonNumber: 10,
          episodeNumber: 1,
          aired: new Date("2026-09-25T00:00:00Z"),
          runtime: 87,
        },
        {
          name: "Missing Airdate Localized",
          nameLanguage: "de",
          seasonNumber: 10,
          episodeNumber: 2,
          aired: null,
          runtime: 87,
        },
      ],
    };

    const merged = mergeSonarrShow(
      baseSameLang,
      makeSonarrShow([
        {
          sonarrId: 1001,
          seriesId: 42,
          seasonNumber: 10,
          episodeNumber: 1,
          title: "Completely Different Episode",
          aired: new Date("2026-09-25T19:00:00Z"),
          airedDay: "2026-09-25",
          expectedRuntimeSeconds: 87 * 60,
          monitored: true,
          hasFile: false,
        },
        {
          sonarrId: 1002,
          seriesId: 42,
          seasonNumber: 10,
          episodeNumber: 2,
          title: "Different Title Without Airdate",
          aired: new Date("2026-10-02T19:00:00Z"),
          airedDay: "2026-10-02",
          expectedRuntimeSeconds: 87 * 60,
          monitored: true,
          hasFile: false,
        },
      ])
    );

    expect(merged?.sonarrBlockedCoordinates).toEqual(["10:1", "10:2"]);
  });
});
