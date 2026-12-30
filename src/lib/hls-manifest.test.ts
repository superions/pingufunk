import { describe, expect, it } from "vitest";
import {
  parseHlsAttributes,
  parseHlsChannels,
  parseHlsCodecsToSourceMediaCodecs,
  parseHlsMasterManifest,
  resolveSafeHlsUrl,
} from "./hls-manifest";

describe("RFC-8216 HLS master manifest parser", () => {
  it("parses quoted attributes containing commas without splitting values", () => {
    const attrs = parseHlsAttributes(
      'TYPE=AUDIO,GROUP-ID="aud-1",LANGUAGE="de",NAME="Deutsch, Stereo",CHARACTERISTICS="public.accessibility.describes-video,tv.arte.audio.version.vaaud-deu",DEFAULT=YES,URI="audio/de.m3u8"'
    );
    expect(attrs).toEqual({
      TYPE: "AUDIO",
      "GROUP-ID": "aud-1",
      LANGUAGE: "de",
      NAME: "Deutsch, Stereo",
      CHARACTERISTICS: "public.accessibility.describes-video,tv.arte.audio.version.vaaud-deu",
      DEFAULT: "YES",
      URI: "audio/de.m3u8",
    });
  });

  it("parses audio tracks, subtitle tracks, accessibility flags, and video variants with relative URI resolution", () => {
    const master = "https://cdn.example.invalid/hls/prog-42/master.m3u8?token=abc";
    const manifest = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",LANGUAGE="deu",NAME="Deutsch",DEFAULT=YES,AUTOSELECT=YES,URI="audio/deu/index.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",LANGUAGE="deu",NAME="Audiodeskription",CHARACTERISTICS="public.accessibility.describes-video",URI="audio/ad/index.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",LANGUAGE="deu",NAME="Klare Sprache",CHARACTERISTICS="public.accessibility.enhances-speech-intelligibility",URI="audio/ks/index.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",LANGUAGE="eng",NAME="Originalton (Englisch)",AUTOSELECT=YES,URI="audio/eng/index.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="deu",NAME="Deutsch (HoH)",CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound",URI="../subs/deu-hoh.m3u8"
#EXT-X-SUBTITLE-COMMENT-IGNORED
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="deu",NAME="Deutsch Forced",FORCED=YES,URI="../subs/deu-forced.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4500000,AVERAGE-BANDWIDTH=4100000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aac",SUBTITLES="subs"
video/1080p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=1280x720,CODECS="hvc1.1.6.L120.90",AUDIO="aac",SUBTITLES="subs"
video/720p.m3u8
`;

    const parsed = parseHlsMasterManifest(manifest, master);
    expect(parsed.masterUrl).toBe(master);
    expect(parsed.audioTracks).toHaveLength(4);
    expect(parsed.audioTracks[0]).toMatchObject({
      type: "AUDIO",
      groupId: "aac",
      language: "deu",
      name: "Deutsch",
      isDefault: true,
      autoSelect: true,
      describesVideo: false,
      enhancesSpeech: false,
      uri: "https://cdn.example.invalid/hls/prog-42/audio/deu/index.m3u8",
    });
    expect(parsed.audioTracks[1]).toMatchObject({
      name: "Audiodeskription",
      describesVideo: true,
      enhancesSpeech: false,
    });
    expect(parsed.audioTracks[2]).toMatchObject({
      name: "Klare Sprache",
      describesVideo: false,
      enhancesSpeech: true,
    });
    expect(parsed.audioTracks[3]).toMatchObject({
      language: "eng",
      name: "Originalton (Englisch)",
    });

    expect(parsed.subtitleTracks).toHaveLength(2);
    expect(parsed.subtitleTracks[0]).toMatchObject({
      type: "SUBTITLES",
      language: "deu",
      transcribesSpokenDialog: true,
      describesMusicAndSound: true,
      forced: false,
      uri: "https://cdn.example.invalid/hls/subs/deu-hoh.m3u8",
    });
    expect(parsed.subtitleTracks[1]).toMatchObject({
      forced: true,
      uri: "https://cdn.example.invalid/hls/subs/deu-forced.m3u8",
    });

    expect(parsed.variants).toHaveLength(2);
    expect(parsed.variants[0]).toEqual({
      uri: "https://cdn.example.invalid/hls/prog-42/video/1080p.m3u8",
      bandwidth: 4_500_000,
      averageBandwidth: 4_100_000,
      width: 1920,
      height: 1080,
      codecs: "avc1.640028,mp4a.40.2",
      audioGroupId: "aac",
      subtitlesGroupId: "subs",
    });
    expect(parsed.variants[1]).toMatchObject({
      uri: "https://cdn.example.invalid/hls/prog-42/video/720p.m3u8",
      width: 1280,
      height: 720,
    });
  });

  it("rejects missing #EXTM3U, unsafe schemes/credentials/ports, and oversized manifests fail-closed", () => {
    const master = "https://cdn.example.invalid/master.m3u8";
    expect(() => parseHlsMasterManifest("not a playlist", master)).toThrow(/#EXTM3U/);
    expect(() =>
      parseHlsMasterManifest(
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nhttp://insecure.invalid/v.m3u8",
        master
      )
    ).toThrow(/Unsafe HLS/);
    expect(() => resolveSafeHlsUrl("https://user:pass@cdn.example.invalid/a.m3u8", master)).toThrow(
      /Unsafe HLS/
    );
    expect(() => resolveSafeHlsUrl("https://cdn.example.invalid:8443/a.m3u8", master)).toThrow(
      /Unsafe HLS/
    );
    expect(() => resolveSafeHlsUrl("https://127.0.0.1/seg.m3u8", master)).toThrow(/Unsafe HLS/);
    expect(() => resolveSafeHlsUrl("https://169.254.169.254/a.m3u8", master)).toThrow(/Unsafe HLS/);
    expect(() =>
      resolveSafeHlsUrl("https://cdn.example.invalid/not-hls.mp4", master, true)
    ).toThrow(/\.m3u8/);
    expect(() =>
      parseHlsMasterManifest("#EXTM3U\n" + "a".repeat(200), master, { maxBytes: 64 })
    ).toThrow(/byte budget/);
    expect(() =>
      parseHlsMasterManifest("#EXTM3U\n" + "#c\n".repeat(20), master, { maxLines: 10 })
    ).toThrow(/line budget/);
  });

  it("parses RFC-8216 CHANNELS (2, 6, 6/JOC, 8) and CODECS into SourceMediaCodecs (R4.4a)", () => {
    expect(parseHlsChannels("2")).toBe(2);
    expect(parseHlsChannels("6")).toBe(6);
    expect(parseHlsChannels("6/JOC")).toBe(6);
    expect(parseHlsChannels("8")).toBe(8);
    expect(parseHlsChannels("invalid")).toBeNull();

    const master = "https://cdn.example.invalid/hls/master.m3u8";
    const manifest = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a51",NAME="Deutsch 5.1",LANGUAGE="de",CHANNELS="6",DEFAULT=YES,URI="de-51.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a20",NAME="Deutsch Stereo",LANGUAGE="de",CHANNELS="2",URI="de-20.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="hvc1.1.6.L120.90,ec-3",AUDIO="a51"',
      "video-hevc.m3u8",
    ].join("\n");
    const parsed = parseHlsMasterManifest(manifest, master);
    expect(parsed.audioTracks[0]?.channels).toBe(6);
    expect(parsed.audioTracks[1]?.channels).toBe(2);
    expect(
      parseHlsCodecsToSourceMediaCodecs(parsed.variants[0]?.codecs, parsed.audioTracks[0]?.channels)
    ).toEqual({
      videoCodec: "hevc",
      audioCodec: "eac3",
      audioChannels: "5.1",
    });
  });
});
