import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const { state, access, mkdir, unlink } = vi.hoisted(() => ({
  state: {
    calls: [] as string[][],
    autoClose: true,
    child: null as (EventEmitter & { stderr: EventEmitter; kill: ReturnType<typeof vi.fn> }) | null,
  },
  access: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  unlink: vi.fn(async () => undefined),
}));

vi.mock("child_process", () => ({
  spawn: vi.fn((_command: string, args: string[]) => {
    state.calls.push(args);
    const child = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
    };
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    state.child = child;
    if (state.autoClose) queueMicrotask(() => child.emit("close", 0));
    return child;
  }),
}));

vi.mock("fs/promises", () => ({
  access,
  mkdir,
  unlink,
}));

import {
  convertMp4ToMkv,
  correctAudioLanguageTag,
  correctGermanAudioTag,
  ensureFfmpegExists,
  mergeVideoAudio,
  muxSubtitlesIntoMkv,
} from "./ffmpeg";
import { buildMkvMetadataArgs, sanitizeMkvMetadata } from "./ffmpeg-args";

beforeEach(() => {
  state.calls.length = 0;
  state.autoClose = true;
  state.child = null;
  access.mockReset();
  access.mockResolvedValue(undefined);
  mkdir.mockClear();
  unlink.mockClear();
});

it("labels a provider-selected German audio stream while copying its content", async () => {
  await mergeVideoAudio(
    "/synthetic/video.mp4",
    "/synthetic/audio.mp4",
    "/synthetic/out.mkv",
    undefined,
    false,
    "de"
  );
  expect(state.calls[0]).toEqual(
    expect.arrayContaining(["-c", "copy", "-metadata:s:a:0", "language=deu"])
  );
});

it("aborts a mux without claiming completion before close, even with exit code zero", async () => {
  state.autoClose = false;
  const controller = new AbortController();
  const work = mergeVideoAudio(
    "/synthetic/video.mp4",
    "/synthetic/audio.mp4",
    "/synthetic/out.mkv",
    controller.signal
  );
  await vi.waitFor(() => expect(state.child).not.toBeNull());
  let settled = false;
  void work.then(() => {
    settled = true;
  });
  controller.abort();
  expect(state.child!.kill).toHaveBeenCalledWith("SIGTERM");
  expect(settled).toBe(false);
  state.child!.emit("close", 0);
  expect((await work).success).toBe(false);
});

it("never downloads an unverified FFmpeg binary when missing (CWE-494)", async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  try {
    for (const writes of ["0", "1"]) {
      vi.stubEnv("PINGUFUNK_WRITES_ENABLED", writes);
      access.mockRejectedValueOnce(new Error("missing"));
      expect(await ensureFfmpegExists()).toBe(false);
    }
    expect(mkdir).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

describe("FFmpeg language metadata", () => {
  it("changes the audio language label while copying all streams", async () => {
    await correctGermanAudioTag("/synthetic/input.mp4", "/synthetic/corrected.mp4");
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toEqual(
      expect.arrayContaining([
        "-map",
        "0",
        "-map_metadata",
        "0",
        "-c",
        "copy",
        "-metadata:s:a:0",
        "language=deu",
      ])
    );
  });

  it.each(["foreign", "OV", "unknown", "multitrack"])(
    "does not invent German track metadata for %s inputs",
    async (fixture) => {
      const result = await convertMp4ToMkv(`/synthetic/${fixture}.mp4`, "/synthetic/output.mkv");

      expect(result.success).toBe(true);
      expect(state.calls).toHaveLength(1);
      expect(state.calls[0]).toEqual(
        expect.arrayContaining(["-map", "0:v", "-map", "0:a", "-c", "copy"])
      );
      expect(state.calls[0]).not.toContain("-metadata:s:a:0");
      expect(state.calls[0]).not.toContain("language=ger");
    }
  );

  it("keeps the HLS video/audio stream-copy mapping without a forged language", async () => {
    const result = await mergeVideoAudio(
      "/synthetic/video-only.mp4",
      "/synthetic/audio-only.m4a",
      "/synthetic/merged.mkv"
    );

    expect(result.success).toBe(true);
    expect(state.calls[0]).toEqual(
      expect.arrayContaining(["-map", "0:v:0", "-map", "1:a:0", "-c", "copy"])
    );
    expect(state.calls[0]).not.toContain("-metadata:s:a:0");
    expect(state.calls[0]).not.toContain("language=ger");
  });

  it("muxes staged SRT subtitles losslessly into MKV with language and hearing_impaired/forced dispositions", async () => {
    const result = await convertMp4ToMkv(
      "/synthetic/video.mp4",
      "/synthetic/out.mkv",
      undefined,
      undefined,
      [
        {
          path: "/synthetic/sub0.srt",
          language: "deu",
          hearingImpaired: true,
          forced: false,
          label: "Deutsch (HoH)",
        },
        {
          path: "/synthetic/sub1.srt",
          language: "de",
          hearingImpaired: false,
          forced: true,
        },
      ]
    );
    expect(result.success).toBe(true);
    expect(state.calls[0]).toEqual(
      expect.arrayContaining([
        "-i",
        "/synthetic/sub0.srt",
        "-i",
        "/synthetic/sub1.srt",
        "-map",
        "1:0",
        "-map",
        "2:0",
        "-c:v",
        "copy",
        "-c:a",
        "copy",
        "-c:s",
        "srt",
        "-metadata:s:s:0",
        "language=deu",
        "-disposition:s:0",
        "hearing_impaired",
        "-metadata:s:s:1",
        "language=deu",
        "-disposition:s:1",
        "forced",
      ])
    );

    state.calls.length = 0;
    const mkvMux = await muxSubtitlesIntoMkv("/synthetic/in.mkv", "/synthetic/muxed.mkv", [
      { path: "/synthetic/sub0.srt", language: "eng", hearingImpaired: false, forced: false },
    ]);
    expect(mkvMux.success).toBe(true);
    expect(state.calls[0]).toEqual(
      expect.arrayContaining(["-c:s", "srt", "-metadata:s:s:0", "language=eng"])
    );
  });

  it("muxes dual-audio MKV with German default track and non-default original track", async () => {
    const result = await mergeVideoAudio(
      "/synthetic/video.mp4",
      "/synthetic/audio-de.mp4",
      "/synthetic/dual.mkv",
      undefined,
      false,
      "de",
      { path: "/synthetic/audio-en.mp4", language: "eng", title: "Originalton (Englisch)" }
    );
    expect(result.success).toBe(true);
    expect(state.calls[0]).toEqual(
      expect.arrayContaining([
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-map",
        "2:a:0",
        "-metadata:s:a:0",
        "language=deu",
        "-disposition:a:0",
        "default",
        "-metadata:s:a:1",
        "language=eng",
        "-disposition:a:1",
        "0",
        "-metadata:s:a:1",
        "title=Originalton (Englisch)",
      ])
    );
  });

  it("sanitizes MKV container metadata and passes lossless tags through convertMp4ToMkv, muxSubtitlesIntoMkv, and mergeVideoAudio", async () => {
    const longTitle = `Tatort:\u0000\nFolge\t1\u001f ${"X".repeat(300)}`;
    const sanitized = sanitizeMkvMetadata({
      title: longTitle,
      date: "2024-06-15T20:15:00Z",
      broadcaster: "ARD\r\nDas Erste",
    });
    expect(sanitized).toEqual({
      title: `Tatort: Folge 1 ${"X".repeat(250)}`.slice(0, 250).trim(),
      date: "2024-06-15",
      broadcaster: "ARD Das Erste",
    });
    expect(sanitizeMkvMetadata({ date: "not-a-date", title: "\u0000\n\t" })).toBeUndefined();

    expect(buildMkvMetadataArgs({ title: "Doku", date: "2025-01-10", broadcaster: "ZDF" })).toEqual(
      [
        "-metadata",
        "title=Doku",
        "-metadata",
        "date=2025-01-10",
        "-metadata",
        "comment=Sender: ZDF",
      ]
    );

    state.calls.length = 0;
    await convertMp4ToMkv("/synthetic/in.mp4", "/synthetic/out.mkv", undefined, undefined, [], {
      title: "Film\n2025",
      date: "2025-03-04",
      broadcaster: "ARTE",
    });
    expect(state.calls[0]).toEqual(
      expect.arrayContaining([
        "-c",
        "copy",
        "-metadata",
        "title=Film 2025",
        "-metadata",
        "date=2025-03-04",
        "-metadata",
        "comment=Sender: ARTE",
      ])
    );

    state.calls.length = 0;
    await muxSubtitlesIntoMkv(
      "/synthetic/in.mkv",
      "/synthetic/out-sub.mkv",
      [{ path: "/synthetic/sub.srt", language: "deu", hearingImpaired: false, forced: false }],
      undefined,
      { title: "Film 2025", broadcaster: "ARTE" }
    );
    expect(state.calls[0]).toEqual(
      expect.arrayContaining([
        "-map_metadata",
        "0",
        "-c:v",
        "copy",
        "-c:a",
        "copy",
        "-c:s",
        "srt",
        "-metadata",
        "title=Film 2025",
        "-metadata",
        "comment=Sender: ARTE",
      ])
    );

    state.calls.length = 0;
    await mergeVideoAudio(
      "/synthetic/v.mp4",
      "/synthetic/a.mp4",
      "/synthetic/merged.mkv",
      undefined,
      false,
      "de",
      undefined,
      { title: "YouTube Clip", date: "2025-05-01", broadcaster: "YouTube" }
    );
    expect(state.calls[0]).toEqual(
      expect.arrayContaining([
        "-c",
        "copy",
        "-metadata",
        "title=YouTube Clip",
        "-metadata",
        "date=2025-05-01",
        "-metadata",
        "comment=Sender: YouTube",
      ])
    );

    // Dual-audio merge defaults primary audio language to `deu` even when selectedAudioLanguage is omitted
    state.calls.length = 0;
    await mergeVideoAudio(
      "/synthetic/v.mp4",
      "/synthetic/a.mp4",
      "/synthetic/dual-default-lang.mkv",
      undefined,
      false,
      undefined,
      { path: "/synthetic/ov.mp4", language: "en", title: "Originalton (EN)" }
    );
    expect(state.calls[0]).toEqual(
      expect.arrayContaining([
        "-metadata:s:a:0",
        "language=deu",
        "-metadata:s:a:0",
        "title=Deutsch",
        "-disposition:a:0",
        "default",
        "-metadata:s:a:1",
        "language=eng",
        "-disposition:a:1",
        "0",
      ])
    );
  });

  it("preserves source MP4 for caller cleanup and caches Duration past the 64 KB stderr tail", async () => {
    state.autoClose = false;
    const progress: number[] = [];
    const done = convertMp4ToMkv("/synthetic/source.mp4", "/synthetic/out.mkv", (pct) =>
      progress.push(pct)
    );
    await vi.waitFor(() => expect(state.child).not.toBeNull());
    state.child!.stderr.emit("data", Buffer.from("  Duration: 01:00:00.00, start: 0.000000\n"));
    // Roll stderr past 64 KB so Duration falls out of the tail buffer.
    state.child!.stderr.emit("data", Buffer.from("x".repeat(70_000)));
    state.child!.stderr.emit(
      "data",
      Buffer.from("frame=100 time=00:30:00.00 bitrate=1000kbits/s\n")
    );
    state.child!.emit("close", 0);

    expect(await done).toEqual({ success: true, outputPath: "/synthetic/out.mkv" });
    expect(progress).toEqual([50]);
    expect(unlink).not.toHaveBeenCalled();
  });

  it("places -protocol_whitelist file immediately before every -i input across all FFmpeg builders", async () => {
    const assertEveryInputWhitelisted = (args: string[]) => {
      let inputCount = 0;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "-i") {
          inputCount++;
          expect(args[i - 2]).toBe("-protocol_whitelist");
          expect(args[i - 1]).toBe("file");
        }
      }
      expect(inputCount).toBeGreaterThan(0);
    };

    state.calls.length = 0;
    await convertMp4ToMkv(
      "/synthetic/video.mp4",
      "/synthetic/out.mkv",
      undefined,
      undefined,
      [{ path: "/synthetic/sub.srt", language: "deu", hearingImpaired: false, forced: false }],
      undefined,
      { path: "/synthetic/ov.mp4", language: "eng", title: "OV" }
    );
    assertEveryInputWhitelisted(state.calls[0]);

    state.calls.length = 0;
    await muxSubtitlesIntoMkv("/synthetic/in.mkv", "/synthetic/out.mkv", [
      { path: "/synthetic/sub0.srt", language: "deu", hearingImpaired: false, forced: false },
      { path: "/synthetic/sub1.srt", language: "eng", hearingImpaired: false, forced: false },
    ]);
    assertEveryInputWhitelisted(state.calls[0]);

    state.calls.length = 0;
    await mergeVideoAudio(
      "/synthetic/video.mp4",
      "/synthetic/audio.mp4",
      "/synthetic/out.mkv",
      undefined,
      false,
      "de",
      { path: "/synthetic/ov.mp4", language: "fra" }
    );
    assertEveryInputWhitelisted(state.calls[0]);
  });

  it("tags primary audio, subtitles, and 3rd AD track (visual_impaired) in a single FFmpeg pass and supports non-German language tags (R4.4a)", async () => {
    state.calls.length = 0;
    const singlePass = await convertMp4ToMkv(
      "/synthetic/video.mp4",
      "/synthetic/single-pass.mkv",
      undefined,
      undefined,
      [{ path: "/synthetic/sub.srt", language: "deu", hearingImpaired: false, forced: false }],
      { title: "Tatort", broadcaster: "ARD" },
      [
        { path: "/synthetic/ov.mp4", language: "eng", title: "Originalton", kind: "original" },
        {
          path: "/synthetic/ad.mp4",
          language: "de",
          title: "Audiodeskription",
          kind: "audio-description",
        },
      ],
      "de"
    );
    expect(singlePass.success).toBe(true);
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toEqual(
      expect.arrayContaining([
        "-map",
        "0:v:0",
        "-map",
        "0:a:0",
        "-map",
        "1:a:0",
        "-map",
        "2:a:0",
        "-map",
        "3:0",
        "-metadata:s:a:0",
        "language=deu",
        "-disposition:a:0",
        "default",
        "-metadata:s:a:1",
        "language=eng",
        "-disposition:a:1",
        "0",
        "-metadata:s:a:2",
        "language=deu",
        "-disposition:a:2",
        "visual_impaired",
        "-metadata:s:s:0",
        "language=deu",
      ])
    );

    // Non-German language tag helper supports eng/fra and rejects und.
    state.calls.length = 0;
    await correctAudioLanguageTag("/synthetic/en.mp4", "/synthetic/en-tagged.mp4", "eng");
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toEqual(expect.arrayContaining(["-metadata:s:a:0", "language=eng"]));
    await expect(
      correctAudioLanguageTag("/synthetic/x.mp4", "/synthetic/y.mp4", "und")
    ).rejects.toThrow(/Invalid audio language code/);
  });

  it("offsets new subtitle metadata past existing 0:s streams and writes rich MP4/MKV metadata, chapters, and MKV cover attachment (R4.4b)", async () => {
    state.calls.length = 0;
    const muxed = await muxSubtitlesIntoMkv(
      "/synthetic/has-existing-sub.mkv",
      "/synthetic/appended-sub.mkv",
      [{ path: "/synthetic/new-en.srt", language: "eng", hearingImpaired: false, forced: true }],
      undefined,
      {
        title: "Tatort",
        show: "Tatort",
        season: 2026,
        episode: 3,
        date: "2026-04-01",
        broadcaster: "ARD",
        description: "Beschreibung",
        coverArtPath: "/synthetic/cover.jpg",
        coverArtMimeType: "image/jpeg",
        chaptersFilePath: "/synthetic/chapters.ffmeta",
      },
      1 // 1 pre-existing subtitle stream -> new track MUST use index 1, never index 0!
    );
    expect(muxed.success).toBe(true);
    expect(state.calls[0]).not.toContain("-metadata:s:s:0");
    expect(state.calls[0]).toEqual(
      expect.arrayContaining([
        "-metadata:s:s:1",
        "language=eng",
        "-disposition:s:1",
        "forced",
        "-metadata",
        "show=Tatort",
        "-metadata",
        "season_number=2026",
        "-metadata",
        "episode_sort=3",
        "-metadata",
        "description=Beschreibung",
        "-map_chapters",
        "2",
        "-attach",
        "/synthetic/cover.jpg",
        "-metadata:s:t",
        "mimetype=image/jpeg",
      ])
    );

    // MP4 merge also receives rich container metadata (never stripped to MKV-only).
    state.calls.length = 0;
    await mergeVideoAudio(
      "/synthetic/video.mp4",
      "/synthetic/audio.m4a",
      "/synthetic/out.mp4",
      undefined,
      false,
      "de",
      undefined,
      { title: "YouTube Clip", date: "2026-01-10", broadcaster: "Channel", description: "Info" }
    );
    expect(state.calls[0]).toEqual(
      expect.arrayContaining([
        "-metadata",
        "title=YouTube Clip",
        "-metadata",
        "date=2026-01-10",
        "-metadata",
        "description=Info",
      ])
    );
  });
});
