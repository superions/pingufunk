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
import { applyLanguageEdition } from "@/matching/release-title";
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
  it("contains all 8 standard Newznab top-level category groups and expands parent->child deterministically", () => {
    expect(NEWZNAB_CATEGORIES.map((g) => g.id)).toEqual([
      "1000",
      "2000",
      "3000",
      "4000",
      "5000",
      "6000",
      "7000",
      "8000",
    ]);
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

    const caps = renderCapabilitiesXml();
    expect(caps).toContain('supportedParams="q,tvdbid,imdbid,tmdbid,tvmazeid,rid,season,ep"');
    expect(caps).toContain('supportedParams="q,imdbid,tmdbid,year,genre"');
    expect(caps).toContain('id="1000"');
    expect(caps).toContain('id="5045"');
    expect(caps).toContain('id="8020"');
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

    // Verified non-German audio with originalVersion emits language tag + OV (e.g. FRENCH.OV / ENGLISH.OV)
    const verifiedOv = applyLanguageEdition(
      "Show.S01E01.1080p.WEB.h264-MEDiATHEK",
      makeItem({ audioLanguage: "fr-FR", originalVersion: true })
    );
    expect(verifiedOv).toBe("Show.S01E01.FRENCH.OV.1080p.WEB.h264-MEDiATHEK");

    const verifiedEnOv = applyLanguageEdition(
      "Show.S01E01.1080p.WEB.h264-MEDiATHEK",
      makeItem({ audioLanguage: "en", originalVersion: true })
    );
    expect(verifiedEnOv).toBe("Show.S01E01.ENGLISH.OV.1080p.WEB.h264-MEDiATHEK");

    // Verified German + non-German secondary audio emits GERMAN.DL ONLY when dualAudioEnabled is true
    const dualItem = makeItem({
      audioLanguage: "deu",
      sourceAudioTracks: [
        { language: "deu", kind: "standard" },
        {
          language: "eng",
          kind: "original",
          url: "https://cdn.example.invalid/ov-en.mp4",
        },
      ],
    });
    expect(applyLanguageEdition("Show.S01E01.1080p.WEB.h264-MEDiATHEK", dualItem)).toBe(
      "Show.S01E01.GERMAN.1080p.WEB.h264-MEDiATHEK"
    );
    expect(
      applyLanguageEdition("Show.S01E01.1080p.WEB.h264-MEDiATHEK", dualItem, {
        dualAudioEnabled: true,
      })
    ).toBe("Show.S01E01.GERMAN.DL.1080p.WEB.h264-MEDiATHEK");
    // Accessibility variants must never emit DL even when dualAudioEnabled is true
    expect(
      applyLanguageEdition(
        "Show.S01E01.1080p.WEB.h264-MEDiATHEK",
        { ...dualItem, audioDescription: true },
        { dualAudioEnabled: true }
      )
    ).toBe("Show.S01E01.GERMAN.AD.1080p.WEB.h264-MEDiATHEK");

    // SRF/ORF HLS items WITH verified secondary audio emit GERMAN.DL now that resolveStream supports secondaryAudio
    const srfHlsItem = makeItem({
      channel: "SRF",
      url_video: "https://srf-vod.akamaized.net/master.m3u8",
      audioLanguage: "deu",
      sourceAudioTracks: [
        { language: "deu", kind: "standard" },
        { language: "eng", kind: "original", url: "https://srf-vod.akamaized.net/en.m3u8" },
      ],
    });
    expect(
      applyLanguageEdition("Show.S01E01.1080p.WEB.h264-MEDiATHEK", srfHlsItem, {
        dualAudioEnabled: true,
        renditionUrl: "https://srf-vod.akamaized.net/master.m3u8",
      })
    ).toBe("Show.S01E01.GERMAN.DL.1080p.WEB.h264-MEDiATHEK");

    // YouTube items must NEVER emit DL even with sourceAudioTracks present
    expect(
      applyLanguageEdition(
        "Show.S01E01.1080p.WEB.h264-MEDiATHEK",
        { ...srfHlsItem, sourceProviderId: "youtube" },
        {
          dualAudioEnabled: true,
          renditionUrl: "https://srf-vod.akamaized.net/master.m3u8",
        }
      )
    ).toBe("Show.S01E01.GERMAN.1080p.WEB.h264-MEDiATHEK");

    // MP4 rendition on an item whose secondary track is HLS (.m3u8) or mul must NOT emit DL
    const mp4WithHlsSecondary = makeItem({
      channel: "ZDF",
      url_video: "https://rodlzdf.akamaized.net/de/video.mp4",
      audioLanguage: "deu",
      sourceAudioTracks: [
        { language: "eng", kind: "original", url: "https://zdf.akamaized.net/audio-en.m3u8" },
        { language: "mul", kind: "original", url: "https://rodlzdf.akamaized.net/de/mul.mp4" },
      ],
    });
    expect(
      applyLanguageEdition("Show.S01E01.1080p.WEB.h264-MEDiATHEK", mp4WithHlsSecondary, {
        dualAudioEnabled: true,
        renditionUrl: "https://rodlzdf.akamaized.net/de/video.mp4",
      })
    ).toBe("Show.S01E01.GERMAN.1080p.WEB.h264-MEDiATHEK");

    // ARTE HLS item WITH verified secondary audio emits GERMAN.DL when dualAudioEnabled is true
    const arteHlsDual = makeItem({
      channel: "ARTE.DE",
      url_video: "https://cdn.arte.tv/master.m3u8",
      audioLanguage: "de",
      sourceAudioTracks: [
        { language: "de", kind: "standard" },
        { language: "fra", kind: "original", url: "https://cdn.arte.tv/fr-ov.m3u8" },
      ],
    });
    expect(
      applyLanguageEdition("Show.S01E01.1080p.WEB.h264-MEDiATHEK", arteHlsDual, {
        dualAudioEnabled: true,
        renditionUrl: "https://cdn.arte.tv/master.m3u8",
      })
    ).toBe("Show.S01E01.GERMAN.DL.1080p.WEB.h264-MEDiATHEK");
  });
});
