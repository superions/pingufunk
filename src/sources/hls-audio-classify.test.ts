import { describe, expect, it } from "vitest";
import type { HlsMediaTrack } from "@/lib/hls-manifest";
import {
  classifyHlsAudioTrack,
  inferLanguageFromName,
  normalizeTrackLang1,
  normalizeTrackLang2,
} from "./hls-audio-classify";
import { inferDirectSubtitleFormat } from "./types";

function audioTrack(overrides: Partial<HlsMediaTrack> = {}): HlsMediaTrack {
  return {
    type: "AUDIO",
    groupId: "audio",
    name: "Deutsch",
    language: "de",
    uri: "https://cdn.example.org/audio/de.m3u8",
    isDefault: true,
    autoSelect: true,
    forced: false,
    characteristics: [],
    describesVideo: false,
    enhancesSpeech: false,
    describesMusicAndSound: false,
    transcribesSpokenDialog: false,
    ...overrides,
  };
}

describe("classifyHlsAudioTrack", () => {
  it("classifies standard German audio without marking OV", () => {
    const result = classifyHlsAudioTrack(audioTrack({ language: "deu", name: "Deutsch" }));
    expect(result.language).toBe("de");
    expect(result.languageIso2).toBe("deu");
    expect(result.kind).toBe("standard");
    expect(result.originalVersion).toBe(false);
    expect(result.audioDescription).toBe(false);
    expect(result.signLanguage).toBe(false);
    expect(result.clearSpeech).toBe(false);
  });

  it("classifies non-German original audio tracks from language code or track label", () => {
    const english = classifyHlsAudioTrack(
      audioTrack({
        language: "eng",
        name: "Originalton (Englisch)",
        uri: "https://cdn.example.org/audio/en.m3u8",
      })
    );
    expect(english.language).toBe("en");
    expect(english.languageIso2).toBe("eng");
    expect(english.kind).toBe("original");
    expect(english.originalVersion).toBe(true);

    const inferredDanish = classifyHlsAudioTrack(
      audioTrack({
        language: "und",
        name: "Originalfassung (Dänisch)",
        uri: "https://cdn.example.org/audio/da.m3u8",
      })
    );
    expect(inferredDanish.language).toBe("da");
    expect(inferredDanish.languageIso2).toBe("dan");
    expect(inferredDanish.kind).toBe("original");
    expect(inferredDanish.originalVersion).toBe(true);
  });

  it("classifies audio description via HLS characteristics, name, or URI token", () => {
    const viaCharacteristic = classifyHlsAudioTrack(
      audioTrack({ name: "Deutsch", describesVideo: true })
    );
    expect(viaCharacteristic.kind).toBe("audio-description");
    expect(viaCharacteristic.audioDescription).toBe(true);
    expect(viaCharacteristic.originalVersion).toBe(false);

    const viaName = classifyHlsAudioTrack(audioTrack({ name: "Audiodeskription", language: "en" }));
    expect(viaName.kind).toBe("audio-description");
    expect(viaName.audioDescription).toBe(true);
    expect(viaName.originalVersion).toBe(false);

    const viaUri = classifyHlsAudioTrack(
      audioTrack({ name: "Tonspur", uri: "https://cdn.example.org/audio_ad.m3u8" })
    );
    expect(viaUri.kind).toBe("audio-description");
    expect(viaUri.audioDescription).toBe(true);
  });

  it("classifies sign language (DGS) and clear speech (KS) tracks cleanly", () => {
    const dgs = classifyHlsAudioTrack(
      audioTrack({
        name: "Gebärdensprache",
        language: "de",
        uri: "https://cdn.example.org/audio/dgs.m3u8",
      })
    );
    expect(dgs.kind).toBe("sign-language");
    expect(dgs.signLanguage).toBe(true);
    expect(dgs.originalVersion).toBe(false);

    const clearSpeechFlag = classifyHlsAudioTrack(
      audioTrack({ name: "Deutsch", language: "de", enhancesSpeech: true })
    );
    expect(clearSpeechFlag.kind).toBe("clear-speech");
    expect(clearSpeechFlag.clearSpeech).toBe(true);
    expect(clearSpeechFlag.originalVersion).toBe(false);

    const clearSpeechLabel = classifyHlsAudioTrack(
      audioTrack({ name: "Klare Sprache", language: "de" })
    );
    expect(clearSpeechLabel.kind).toBe("clear-speech");
    expect(clearSpeechLabel.clearSpeech).toBe(true);
  });

  it("handles unknown and ambiguous track labels fail-closed", () => {
    const unknown = classifyHlsAudioTrack(
      audioTrack({
        language: "und",
        name: "Tonspur 1",
        uri: "https://cdn.example.org/audio/1.m3u8",
      })
    );
    expect(unknown.language).toBeNull();
    expect(unknown.languageIso2).toBeNull();
    expect(unknown.kind).toBe("standard");
    expect(unknown.originalVersion).toBe(false);

    const ovWithoutLang = classifyHlsAudioTrack(
      audioTrack({ language: "zxx", name: "Originalton", uri: "https://cdn.example.org/ov.m3u8" })
    );
    expect(ovWithoutLang.language).toBeNull();
    expect(ovWithoutLang.kind).toBe("original");
    expect(ovWithoutLang.originalVersion).toBe(true);
  });

  it("normalizes track language codes and infers extended broadcaster names", () => {
    expect(normalizeTrackLang1("deu")).toBe("de");
    expect(normalizeTrackLang1("und")).toBeNull();
    expect(normalizeTrackLang1("mul")).toBeNull();
    expect(normalizeTrackLang1("zxx")).toBeNull();
    expect(normalizeTrackLang2("de")).toBe("deu");
    expect(normalizeTrackLang2("unknown")).toBeNull();

    expect(inferLanguageFromName("Französisch")).toBe("fr");
    expect(inferLanguageFromName("Schwedisch")).toBe("sv");
    expect(inferLanguageFromName("Niederländisch")).toBe("nl");
    expect(inferLanguageFromName("Polnisch")).toBe("pl");
    expect(inferLanguageFromName("Unbekannt")).toBeNull();
  });
});

describe("inferDirectSubtitleFormat", () => {
  it("infers format from URL extensions and query/path tokens", () => {
    expect(inferDirectSubtitleFormat("https://cdn.example.org/sub.vtt")).toBe("vtt");
    expect(inferDirectSubtitleFormat("https://cdn.example.org/sub.srt?token=1")).toBe("srt");
    expect(inferDirectSubtitleFormat("https://cdn.example.org/sub.ttml")).toBe("ttml");
    expect(inferDirectSubtitleFormat("https://cdn.example.org/ttml/12345.xml")).toBe("ttml");
    expect(inferDirectSubtitleFormat("https://cdn.example.org/sub.xml")).toBe("xml");
  });

  it("honors explicit broadcaster format hints over generic extensions", () => {
    expect(inferDirectSubtitleFormat("https://cdn.example.org/sub/123", "webvtt")).toBe("vtt");
    expect(inferDirectSubtitleFormat("https://cdn.example.org/sub/123.xml", "ebutt")).toBe("ttml");
    expect(inferDirectSubtitleFormat("https://cdn.example.org/sub/123.xml", "TTML")).toBe("ttml");
    expect(inferDirectSubtitleFormat("https://cdn.example.org/sub/123.txt", "srt")).toBe("srt");
    expect(inferDirectSubtitleFormat("https://cdn.example.org/sub/123.xml", null)).toBe("xml");
  });
});
