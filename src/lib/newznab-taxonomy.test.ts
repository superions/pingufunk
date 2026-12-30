import { describe, expect, it } from "vitest";
import {
  NEWZNAB_CATEGORIES,
  categoryIdsFromLabel,
  classifyCategoryScope,
  expandCategoryIds,
  getParentCategoryId,
  matchesRequestedCategories,
  parseNewznabCategoryIds,
  renderCapabilitiesXml,
  resolveMediaCategories,
} from "./newznab-taxonomy";
import {
  ALL_LANGUAGES,
  isGermanLanguage,
  languageFfmpegCode,
  languageNewznabName,
  languageReleaseTag,
  lookupLanguage,
  normalizeLanguageIso639_1,
  normalizeLanguageIso639_2,
} from "./languages";
import {
  applyLanguageEdition,
  formatTitle,
  generateMovieTitle,
  generateTitle,
} from "@/matching/release-title";
import { previewReleaseTitle } from "@/matching/explain-common";
import type { ApiResultItem } from "@/types";

function makeItem(overrides: Partial<ApiResultItem> = {}): ApiResultItem {
  return {
    channel: "ARD",
    topic: "Serie",
    title: "Folge 1",
    description: "",
    filmlisteTimestamp: 1_700_000_000,
    duration: 2700,
    size: 500_000_000,
    url_website: "https://example.invalid/ep1",
    url_video: "https://cdn.example.invalid/ep1.mp4",
    url_video_hd: "",
    url_video_low: "",
    ...overrides,
  };
}

describe("A5.5 Newznab category taxonomy & single <caps> renderer", () => {
  it("exposes only actively produced Movie/TV categories in <caps> while preserving parent classification for foreign categories (R3.3)", () => {
    expect(NEWZNAB_CATEGORIES.map((g) => g.id)).toEqual(["2000", "5000"]);
    expect(getParentCategoryId("2045")).toBe("2000");
    expect(getParentCategoryId("5080")).toBe("5000");
    expect(getParentCategoryId("7020")).toBe("7000");
    expect(getParentCategoryId("9999")).toBeNull();

    const expandedTv = expandCategoryIds(["5000"]);
    expect(expandedTv.has("5000")).toBe(true);
    expect(expandedTv.has("5040")).toBe(true);
    expect(expandedTv.has("5045")).toBe(true);
    expect(expandedTv.has("2000")).toBe(false);

    expect(matchesRequestedCategories(["5000", "5040", "5010"], ["5000"])).toBe(true);
    expect(matchesRequestedCategories(["5000", "5040", "5010"], ["5040"])).toBe(true);
    expect(matchesRequestedCategories(["5000", "5030", "5010"], ["5040"])).toBe(false);
    expect(matchesRequestedCategories(["5000", "5040"], ["2000"])).toBe(false);
    expect(matchesRequestedCategories(["2000", "2045"], ["2045"])).toBe(true);
    expect(matchesRequestedCategories(["5000", "5040"], [])).toBe(true);

    expect(classifyCategoryScope(parseNewznabCategoryIds("2000,5040"))).toEqual({
      hasMovie: true,
      hasTv: true,
      hasOther: false,
      isEmpty: false,
    });
    expect(classifyCategoryScope(parseNewznabCategoryIds("3000,7020"))).toEqual({
      hasMovie: false,
      hasTv: false,
      hasOther: true,
      isEmpty: false,
    });
  });

  it("maps resolutions and types cleanly without polluting TV releases with 2000-series Movie categories", () => {
    const tvHd = resolveMediaCategories({ kind: "tv", quality: "1080p" });
    expect(tvHd.category).toBe("TV > HD");
    expect(tvHd.categoryIds).toContain("5000");
    expect(tvHd.categoryIds).toContain("5040");
    expect(tvHd.categoryIds).toContain("5010");
    expect(tvHd.categoryIds.some((id) => id.startsWith("2"))).toBe(false);

    const tvUhd = resolveMediaCategories({
      kind: "tv",
      quality: "2160p",
      isAnime: true,
      isDocumentary: true,
    });
    expect(tvUhd.category).toBe("TV > UHD");
    expect(tvUhd.categoryIds).toEqual(
      expect.arrayContaining(["5000", "5045", "5010", "5070", "5080"])
    );

    const movieSd = resolveMediaCategories({ kind: "movie", quality: "576p" });
    expect(movieSd.category).toBe("Movies > SD");
    expect(movieSd.categoryIds).toEqual(expect.arrayContaining(["2000", "2030", "2080"]));
    expect(movieSd.categoryIds.some((id) => id.startsWith("5"))).toBe(false);

    const caps = renderCapabilitiesXml({ url: "https://media.example.invalid/pingufunk" });
    expect(caps).toContain('url="https://media.example.invalid/pingufunk"');
    expect(caps).toContain('supportedParams="q,tvdbid,imdbid,tmdbid,tvmazeid,rid,season,ep"');
    expect(caps).toContain('supportedParams="q,imdbid,tmdbid,year"');
    expect(caps).not.toContain("genre");
    expect(caps).toContain('id="2000"');
    expect(caps).toContain('id="5045"');
    expect(caps).not.toContain('id="1000"');
    expect(caps).not.toContain('id="6000"');
    expect(caps).not.toContain('id="8020"');
  });

  it("maps category labels back to canonical Newznab IDs without falsely stamping HD (R1.1)", () => {
    expect(categoryIdsFromLabel("TV > SD")).toEqual(["5000", "5030", "5010"]);
    expect(categoryIdsFromLabel("TV > HD")).toEqual(["5000", "5040", "5010"]);
    expect(categoryIdsFromLabel("TV > UHD")).toEqual(["5000", "5045", "5010"]);
    expect(categoryIdsFromLabel("Movies > SD")).toEqual(["2000", "2030", "2080"]);
    expect(categoryIdsFromLabel("Movies > HD")).toEqual(["2000", "2040", "2080"]);
    expect(categoryIdsFromLabel("Movies > UHD")).toEqual(["2000", "2045", "2080"]);
    expect(categoryIdsFromLabel("TV > Documentary")).toEqual(["5000", "5080"]);
    expect(categoryIdsFromLabel("Movies > Foreign")).toEqual(["2000", "2010"]);
    expect(categoryIdsFromLabel("TV")).toEqual(["5000"]);
    expect(categoryIdsFromLabel("Movies")).toEqual(["2000"]);
    expect(categoryIdsFromLabel("Movies > UnknownSub")).toEqual(["2000"]);
    expect(categoryIdsFromLabel("Unknown")).toEqual(["5000"]);
  });
});

describe("A5.5 ISO-639 / Arr / Newznab / FFmpeg language registry", () => {
  it("normalizes ISO-639-1, ISO-639-2/B, ISO-639-2/T, BCP-47, English and German names bidirectionally", () => {
    expect(ALL_LANGUAGES.length).toBeGreaterThanOrEqual(70);

    for (const input of ["de", "deu", "ger", "de-DE", "de_AT", "German", "Deutsch", "GERMAN"]) {
      expect(isGermanLanguage(input)).toBe(true);
      expect(normalizeLanguageIso639_1(input)).toBe("de");
      expect(normalizeLanguageIso639_2(input)).toBe("deu");
      expect(languageNewznabName(input)).toBe("German");
      expect(languageReleaseTag(input)).toBe("GERMAN");
      expect(languageFfmpegCode(input)).toBe("deu");
    }

    // Bibliographic vs terminological 639-2 codes
    expect(normalizeLanguageIso639_1("fre")).toBe("fr");
    expect(normalizeLanguageIso639_2("fre")).toBe("fra");
    expect(languageNewznabName("fr-CH")).toBe("French");
    expect(languageReleaseTag("dut")).toBe("DUTCH");
    expect(languageFfmpegCode("cze")).toBe("ces");
    expect(languageNewznabName("chi")).toBe("Chinese");
    expect(languageReleaseTag("mul")).toBe("MULTi");
    expect(lookupLanguage("und")?.ffmpegCode).toBe("und");
    expect(normalizeLanguageIso639_1("und")).toBeNull();
    expect(languageReleaseTag("und")).toBeNull();
    expect(isGermanLanguage("en")).toBe(false);
    expect(isGermanLanguage("")).toBe(false);
  });

  it("strips unverified source language tags and emits tags only from verified source evidence", () => {
    // Unverified source claims GERMAN & ENGLISH in title -> both stripped cleanly
    const stripped = applyLanguageEdition(
      "Show.S01E01.GERMAN.ENGLISH.1080p.WEB.h264-MEDiATHEK",
      makeItem()
    );
    expect(stripped).toBe("Show.S01E01.1080p.WEB.h264-MEDiATHEK");

    // Verified German audio emits GERMAN (never SUBBED even with subtitleLanguage="de")
    const verifiedDe = applyLanguageEdition(
      "Show.S01E01.1080p.WEB.h264-MEDiATHEK",
      makeItem({ audioLanguage: "deu", subtitleLanguage: "de" })
    );
    expect(verifiedDe).toBe("Show.S01E01.GERMAN.1080p.WEB.h264-MEDiATHEK");
    expect(verifiedDe).not.toContain("SUBBED");

    // Verified non-German audio with originalVersion preserves concrete language tag alongside OV
    const verifiedFrOv = applyLanguageEdition(
      "Show.S01E01.1080p.WEB.h264-MEDiATHEK",
      makeItem({ audioLanguage: "fr-FR", originalVersion: true })
    );
    expect(verifiedFrOv).toBe("Show.S01E01.FRENCH.OV.1080p.WEB.h264-MEDiATHEK");

    const verifiedEnOv = applyLanguageEdition(
      "Show.S01E01.1080p.WEB.h264-MEDiATHEK",
      makeItem({ audioLanguage: "en-US", originalVersion: true })
    );
    expect(verifiedEnOv).toBe("Show.S01E01.ENGLISH.OV.1080p.WEB.h264-MEDiATHEK");

    const unknownOv = applyLanguageEdition(
      "Show.S01E01.1080p.WEB.h264-MEDiATHEK",
      makeItem({ originalVersion: true })
    );
    expect(unknownOv).toBe("Show.S01E01.OV.1080p.WEB.h264-MEDiATHEK");

    // Dual-audio GERMAN.DL only when includeOriginalAudio=true AND non-German original track is proven
    const dualAudioItem = makeItem({
      audioLanguage: "deu",
      sourceAudioTracks: [
        { language: "deu", kind: "standard", url: "https://cdn.example.invalid/de.mp4" },
        { language: "eng", kind: "original", url: "https://cdn.example.invalid/ov.mp4" },
      ],
    });
    expect(
      applyLanguageEdition("Show.S01E01.1080p.WEB.h264-MEDiATHEK", dualAudioItem, {
        includeOriginalAudio: true,
      })
    ).toBe("Show.S01E01.GERMAN.DL.1080p.WEB.h264-MEDiATHEK");
    expect(
      applyLanguageEdition("Show.S01E01.1080p.WEB.h264-MEDiATHEK", dualAudioItem, {
        includeOriginalAudio: false,
      })
    ).toBe("Show.S01E01.GERMAN.1080p.WEB.h264-MEDiATHEK");
    expect(
      applyLanguageEdition(
        "Show.S01E01.1080p.WEB.h264-MEDiATHEK",
        makeItem({ audioLanguage: "deu" }),
        { includeOriginalAudio: true }
      )
    ).toBe("Show.S01E01.GERMAN.1080p.WEB.h264-MEDiATHEK");
  });

  it("cleans & and typographic quotes in formatTitle, renders codec/channel hooks, and keeps previewReleaseTitle 1:1 with real release builders (R3.3)", () => {
    expect(formatTitle("Feuer & Flamme")).toBe("Feuer.&.Flamme");
    expect(formatTitle("„Tatort“ – ‚Der Fall‘")).toBe("Tatort.-.Der.Fall");

    const hevcItem = makeItem({
      channel: "ZDF",
      audioLanguage: "deu",
      url_video_hd: "https://cdn.example.invalid/ep1-1080.mp4",
      sourceVideoDimensions: [
        { url: "https://cdn.example.invalid/ep1-1080.mp4", width: 1920, height: 1080 },
      ],
      sourceAudioTracks: [
        { language: "deu", kind: "standard", url: "https://cdn.example.invalid/de.mp4" },
        { language: "eng", kind: "original", url: "https://cdn.example.invalid/en.mp4" },
      ],
      sourceMediaCodecs: { videoCodec: "hevc", audioCodec: "ac3", audioChannels: "5.1" },
    });
    const episode = {
      seasonNumber: 2,
      episodeNumber: 5,
      name: "„Heißer“ Einsatz & Feuer",
      aired: new Date("2025-05-01T18:00:00Z"),
      runtime: 45,
    };
    const matchInfo = {
      tvdbId: 329324,
      showName: "Feuer & Flamme",
      matchedTitle: "Feuer & Flamme",
      episode,
      item: hevcItem,
    };

    const actualTv = formatTitle(
      generateTitle(matchInfo, "1080p", "standard" as never, {
        includeOriginalAudio: true,
      })
    );
    expect(actualTv).toBe(
      "Feuer.&.Flamme.S02E05.Heisser.Einsatz.&.Feuer.GERMAN.DL.1080p.WEB.DD5.1.HEVC-MEDiATHEK"
    );
    expect(
      previewReleaseTitle({ kind: "episode", match: matchInfo }, { includeOriginalAudio: true })
    ).toBe(actualTv);

    const movie = {
      tmdbId: 438631,
      imdbId: "tt1160419",
      title: "„Dune“ & Co",
      germanTitle: "„Dune“ & Co",
      releaseDate: "2021-09-15",
      runtime: 155,
      aliases: [],
    };
    const actualMovie = formatTitle(
      applyLanguageEdition(generateMovieTitle(movie, "1080p", "hevc", "DD5.1"), hevcItem, {
        includeOriginalAudio: true,
      })
    );
    expect(actualMovie).toBe("Dune.&.Co.2021.GERMAN.DL.1080p.WEB.DD5.1.HEVC-MEDiATHEK");
    expect(
      previewReleaseTitle({ kind: "movie", movie, item: hevcItem }, { includeOriginalAudio: true })
    ).toBe(actualMovie);
  });
});
