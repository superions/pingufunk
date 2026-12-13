import { beforeEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { downloadHlsStream, downloadVideo } from "@/transports/hls-downloader";
import { ensureYtdlpExists, testProxy } from "./ytdlp-binary";

const { spawn, mergeVideoAudio, access, mkdir, unlink, readdir, getSetting } = vi.hoisted(() => ({
  spawn: vi.fn(),
  mergeVideoAudio: vi.fn(
    async (
      _video: string,
      _audio: string,
      outputPath: string,
      ..._rest: unknown[]
    ): Promise<{ success: boolean; outputPath?: string; error?: string }> => ({
      success: true,
      outputPath,
    })
  ),
  unlink: vi.fn(async () => {}),
  access: vi.fn(async () => {}),
  mkdir: vi.fn(async () => {}),
  readdir: vi.fn(async (): Promise<string[]> => []),
  getSetting: vi.fn(async (key: string): Promise<string | null> =>
    key === "download.ytdlpPath" ? "/fixture/yt-dlp" : null
  ),
}));
vi.mock("child_process", () => ({ spawn }));
vi.mock("./ffmpeg", () => ({
  ensureFfmpegExists: vi.fn(async () => true),
  getFfmpegPath: () => "/fixture/ffmpeg",
  mergeVideoAudio,
}));
vi.mock("fs/promises", () => ({
  access,
  mkdir,
  unlink,
  readdir,
}));
vi.mock("@/lib/settings", () => ({ getSetting }));

let child: EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
};

it("downloads the provider-selected German audio playlist instead of default original or AD", async () => {
  const audio = "https://fixture.akamaized.net/german.m3u8";
  const done = downloadHlsStream(
    "https://fixture.akamaized.net/video.m3u8",
    "/tmp/result.mkv",
    undefined,
    "mkv",
    undefined,
    undefined,
    { url: audio, language: "de" }
  );
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  child.emit("close", 0);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  expect(spawn.mock.calls[1][1]).toContain(audio);
  child.emit("close", 0);
  expect((await done).success).toBe(true);
  expect(mergeVideoAudio).toHaveBeenCalledWith(
    expect.any(String),
    expect.any(String),
    "/tmp/result.mkv",
    undefined,
    true,
    "de"
  );
});
beforeEach(() => {
  child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  spawn.mockReset();
  spawn.mockReturnValue(child);
  mergeVideoAudio.mockClear();
  unlink.mockClear();
  access.mockReset();
  access.mockResolvedValue(undefined);
  mkdir.mockClear();
  readdir.mockReset();
  readdir.mockResolvedValue([]);
  getSetting.mockReset();
  getSetting.mockImplementation(async (key: string) =>
    key === "download.ytdlpPath" ? "/fixture/yt-dlp" : null
  );
});

it("never installs a missing yt-dlp binary during maintenance", async () => {
  vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "0");
  vi.stubGlobal("fetch", vi.fn());
  access.mockRejectedValueOnce(new Error("missing"));
  try {
    expect(await ensureYtdlpExists()).toBe(false);
    expect(mkdir).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

it("rejects proxy credentials before they can enter process arguments", async () => {
  getSetting.mockImplementation(async (key: string) =>
    key === "download.proxyUrl" ? "http://user:secret@proxy.invalid" : "/fixture/yt-dlp"
  );
  await expect(testProxy()).rejects.toThrow("Unsupported proxy configuration");
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["mkv", "mp4"] as const)(
  "downloads video and audio separately and muxes them to %s",
  async (container) => {
    const outputPath = `/tmp/result.${container}`;
    const done = downloadHlsStream(
      "https://example.org/master.m3u8",
      outputPath,
      undefined,
      container
    );

    // First yt-dlp call: video-only. Some HLS masters (ORF's APA CDN) put
    // audio in a separate #EXT-X-MEDIA group yt-dlp's own "+" merge can't
    // see, so video and audio are downloaded as two independent calls
    // instead of trusting a single "bestvideo+bestaudio" selector.
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    let args = spawn.mock.calls[0][1];
    expect(args[args.indexOf("-f") + 1]).toBe("bestvideo/best");
    child.emit("close", 0);

    // Second yt-dlp call: audio-only, with a "/best" fallback for HLS
    // masters that only expose combined video+audio variants.
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    args = spawn.mock.calls[1][1];
    expect(args[args.indexOf("-f") + 1]).toBe("bestaudio/best");
    child.emit("close", 0);

    expect(await done).toEqual({ success: true, outputPath });
    expect(mergeVideoAudio).toHaveBeenCalledTimes(1);
    expect(mergeVideoAudio.mock.calls[0][2]).toBe(outputPath);
  }
);

it.each(["video", "audio"] as const)(
  "removes %s sidecars on failure without touching other downloads",
  async (stage) => {
    const done = downloadHlsStream("https://example.org/master.m3u8", "/tmp/result.mkv");
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    const videoArgs = spawn.mock.calls[0][1];
    const videoPath = videoArgs[videoArgs.indexOf("-o") + 1];
    if (stage === "audio") {
      child.emit("close", 0);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    }
    const args = spawn.mock.calls[stage === "video" ? 0 : 1][1];
    const tempPath: string = args[args.indexOf("-o") + 1];
    const basename = tempPath.slice(tempPath.lastIndexOf("/") + 1);
    const sidecars = [".part", ".ytdl", ".part-Frag1"].map((suffix) => basename + suffix);
    const unrelated = [
      "result.mkv",
      ".hls-video-other.mp4.part",
      ".hls-audio-other.mp4.ytdl",
      basename.replace(".mp4", "extra.mp4.part"),
    ];
    readdir.mockResolvedValueOnce([...sidecars, ...unrelated]);
    child.emit("close", 1);

    expect(await done).toEqual({ success: false, error: "yt-dlp exited with code 1" });
    expect(spawn).toHaveBeenCalledTimes(stage === "video" ? 1 : 2);
    expect(unlink).toHaveBeenCalledWith(videoPath);
    expect(unlink).toHaveBeenCalledWith(tempPath);
    for (const name of sidecars) expect(unlink).toHaveBeenCalledWith(`/tmp/${name}`);
    for (const name of unrelated) expect(unlink).not.toHaveBeenCalledWith(`/tmp/${name}`);
  }
);

it("removes the partial output file when the final mux fails", async () => {
  mergeVideoAudio.mockResolvedValueOnce({ success: false, error: "ffmpeg exited with code 1" });
  const done = downloadHlsStream("https://example.org/master.m3u8", "/tmp/result.mkv");

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  child.emit("close", 0);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  child.emit("close", 0);

  expect(await done).toEqual({ success: false, error: "ffmpeg exited with code 1" });
  expect(unlink).toHaveBeenCalledWith("/tmp/result.mkv");
});

it("cleans up the finished video temp file when preparing the audio download rejects before spawning", async () => {
  const done = downloadHlsStream("https://example.org/master.m3u8", "/tmp/result.mkv");
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  const videoArgs = spawn.mock.calls[0][1];
  const videoTempPath = videoArgs[videoArgs.indexOf("-o") + 1];
  child.emit("close", 0);

  // downloadVideo has several awaits before it ever spawns a process
  // (ensureYtdlpExists, getConfiguredYtdlpPath, getProxyUrl, fs.mkdir);
  // any of those can reject - e.g. a settings read hitting a DB error -
  // which downloadVideo doesn't catch itself. That must not skip cleanup
  // of the video file that already finished downloading, and must not
  // turn into an unhandled rejection out of downloadHlsStream.
  getSetting.mockRejectedValueOnce(new Error("db unavailable"));

  expect(await done).toEqual({ success: false, error: "Stream download failed" });
  expect(unlink).toHaveBeenCalledWith(videoTempPath);
  // The audio process never even got to spawn.
  expect(spawn).toHaveBeenCalledTimes(1);
});

it("still reports success if only the final progress callback fails", async () => {
  const onProgress = vi.fn(async (percent: number) => {
    if (percent === 100) throw new Error("db unavailable");
  });
  const done = downloadHlsStream("https://example.org/master.m3u8", "/tmp/result.mkv", onProgress);

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  child.emit("close", 0);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  child.emit("close", 0);

  // The mux already succeeded and the file is in place - a failed final
  // progress report must not turn that into a reported failure (the
  // caller would otherwise skip moving the finished file and mark a
  // successful download as failed).
  expect(await done).toEqual({ success: true, outputPath: "/tmp/result.mkv" });
});

it("awaits pending progress updates before marking a download complete", async () => {
  let release!: () => void;
  const onProgress = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      })
  );
  const done = downloadVideo("https://example.org/master.m3u8", {
    outputPath: "/tmp/result.mkv",
    onProgress,
  });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
  child.stdout.emit(
    "data",
    Buffer.from("[download]  45.2% of 500.00MiB at 10.50MiB/s ETA 00:25\n")
  );
  child.emit("close", 0);
  let completed = false;
  void done.then(() => {
    completed = true;
  });
  await vi.waitFor(() => expect(onProgress).toHaveBeenCalled());
  expect(completed).toBe(false);
  release();
  expect((await done).success).toBe(true);
});

it("continues and succeeds when progress persistence rejects without unhandled rejection", async () => {
  const onProgress = vi.fn(async () => {
    throw new Error("database unavailable");
  });
  const done = downloadVideo("https://example.org/master.m3u8", {
    outputPath: "/tmp/result.mkv",
    onProgress,
  });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
  child.stdout.emit(
    "data",
    Buffer.from("[download]  45.2% of 500.00MiB at 10.50MiB/s ETA 00:25\n")
  );
  await vi.waitFor(() => expect(onProgress).toHaveBeenCalled());
  expect(child.kill).not.toHaveBeenCalled();
  child.emit("close", 0);
  expect((await done).success).toBe(true);
});

it.each([480, 720, 1080] as const)(
  "limits the video download to the requested %ip height",
  async (height) => {
    const done = downloadHlsStream(
      "https://example.org/master.m3u8",
      "/tmp/result.mkv",
      undefined,
      "mkv",
      height
    );
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    const videoArgs = spawn.mock.calls[0][1];
    expect(videoArgs[videoArgs.indexOf("-f") + 1]).toBe(
      `bestvideo[height<=${height}]/best[height<=${height}]`
    );
    child.emit("close", 0);

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    const audioArgs = spawn.mock.calls[1][1];
    expect(audioArgs[audioArgs.indexOf("-f") + 1]).toBe(`bestaudio/best[height<=${height}]`);
    child.emit("close", 0);

    expect((await done).success).toBe(true);
  }
);

it("passes --limit-rate to yt-dlp with a 64K floor when bandwidth limiting is active", async () => {
  const done1 = downloadVideo("https://example.org/master.m3u8", {
    outputPath: "/tmp/limited.mkv",
    limitRateKbps: 512,
  });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  const args1 = spawn.mock.calls[0][1];
  expect(args1[args1.indexOf("--limit-rate") + 1]).toBe("512K");
  child.emit("close", 0);
  expect((await done1).success).toBe(true);

  const done2 = downloadVideo("https://example.org/master.m3u8", {
    outputPath: "/tmp/floor.mkv",
    limitRateKbps: 16,
  });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  const args2 = spawn.mock.calls[1][1];
  expect(args2[args2.indexOf("--limit-rate") + 1]).toBe("64K");
  child.emit("close", 0);
  expect((await done2).success).toBe(true);
});

it("terminates a silent downloader but waits for close before releasing its output", async () => {
  vi.useFakeTimers();
  try {
    const done = downloadVideo("https://example.org/master.m3u8", {
      outputPath: "/tmp/result.mkv",
    });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(2001);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(settled).toBe(false);
    child.emit("close", 0);
    expect(await done).toEqual({ success: false, error: expect.stringContaining("timed out") });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("allows long active downloads and clears the timeout on completion", async () => {
  vi.useFakeTimers();
  try {
    const done = downloadVideo("https://example.org/master.m3u8", {
      outputPath: "/tmp/result.mkv",
    });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    child.stdout.emit("data", Buffer.from("[download] 50%\n"));
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    child.stderr.emit("data", Buffer.from("[Merger] Merging formats\n"));
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(child.kill).not.toHaveBeenCalled();
    child.emit("close", 0);
    expect((await done).success).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("clears the download timeout after a process error", async () => {
  vi.useFakeTimers();
  try {
    const done = downloadVideo("https://example.org/master.m3u8", {
      outputPath: "/tmp/result.mkv",
    });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    child.emit("error", new Error("spawn failed"));
    expect(await done).toEqual({ success: false, error: "yt-dlp process failed" });
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("falls back to single-track primary audio mux when optional dual-audio HLS merge fails", async () => {
  mergeVideoAudio
    .mockResolvedValueOnce({ success: false, error: "FFmpeg exited with code 1" })
    .mockResolvedValueOnce({ success: true, outputPath: "/tmp/fallback.mkv" });

  const done = downloadHlsStream(
    "https://example.org/video.m3u8",
    "/tmp/fallback.mkv",
    undefined,
    "mkv",
    undefined,
    undefined,
    { url: "https://example.org/de.m3u8", language: "de" },
    { url: "https://example.org/fr.m3u8", language: "fra", title: "Français" }
  );

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  child.emit("close", 0);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  child.emit("close", 0);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));
  child.emit("close", 0);

  expect(await done).toEqual({ success: true, outputPath: "/tmp/fallback.mkv" });
  expect(mergeVideoAudio).toHaveBeenCalledTimes(2);
  expect(mergeVideoAudio.mock.calls[0][6]).toMatchObject({ language: "fra" });
  expect(mergeVideoAudio.mock.calls[1][6]).toBeUndefined();
  expect(unlink).toHaveBeenCalledWith("/tmp/fallback.mkv");
});

it("forwards non-German selectedAudio language to mergeVideoAudio without coercing to de", async () => {
  mergeVideoAudio.mockResolvedValueOnce({ success: true, outputPath: "/tmp/ov.mkv" });
  const done = downloadHlsStream(
    "https://example.org/video.m3u8",
    "/tmp/ov.mkv",
    undefined,
    "mkv",
    undefined,
    undefined,
    { url: "https://example.org/en.m3u8", language: "en" }
  );

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  child.emit("close", 0);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  child.emit("close", 0);

  expect(await done).toEqual({ success: true, outputPath: "/tmp/ov.mkv" });
  expect(mergeVideoAudio).toHaveBeenCalledWith(
    expect.any(String),
    expect.any(String),
    "/tmp/ov.mkv",
    undefined,
    true,
    "en"
  );
});

it("reports live progress for yt-dlp HLS fragment lines with spaced approximate sizes, Unknown speed/ETA, HH:MM:SS ETA, and chunk boundaries", async () => {
  const updates: Array<[number, string, string]> = [];
  const done = downloadVideo("https://example.org/master.m3u8", {
    outputPath: "/tmp/hls-progress.mkv",
    onProgress: (percent, speed, eta) => {
      updates.push([percent, speed, eta]);
    },
  });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));

  child.stdout.emit(
    "data",
    Buffer.from(
      "[download]   0.5% of ~  2.10GiB at  Unknown B/s ETA Unknown (frag 1/410)\n" +
        "[download]  12.3% of ~  1.45GiB at    3.21MiB/s ETA 05:12 (frag 45/365)\n"
    )
  );
  // Split a line across two stdout chunks and include an HH:MM:SS ETA.
  child.stdout.emit("data", Buffer.from("[download]  67.8% of ~1.12GiB at "));
  child.stdout.emit("data", Buffer.from("1.25MiB/s ETA 01:05:12 (frag 120/200)\n"));
  child.emit("close", 0);

  expect((await done).success).toBe(true);
  expect(updates).toEqual([
    [0.5, "Unknown B/s", "Unknown"],
    [12.3, "3.21MiB/s", "05:12"],
    [67.8, "1.25MiB/s", "01:05:12"],
  ]);

  // Verify downloadHlsStream forwards rising overall progress + parsed speed from HLS fragment output.
  const overallUpdates: Array<[number, number]> = [];
  const hlsDone = downloadHlsStream(
    "https://example.org/master.m3u8",
    "/tmp/hls-overall.mkv",
    async (percent, _down, _total, speed) => {
      overallUpdates.push([Number(percent.toFixed(2)), speed]);
    }
  );
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  child.stdout.emit(
    "data",
    Buffer.from("[download]  20.0% of ~  1.50GiB at    4.00MiB/s ETA 04:00 (frag 80/400)\n")
  );
  child.emit("close", 0);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));
  child.stdout.emit(
    "data",
    Buffer.from("[download]  50.0% of ~  80.00MiB at    2.00MiB/s ETA 00:20 (frag 200/400)\n")
  );
  child.emit("close", 0);

  expect((await hlsDone).success).toBe(true);
  expect(overallUpdates).toEqual([
    [17, 4 * 1024 * 1024],
    [90, 2 * 1024 * 1024],
    [100, 0],
  ]);
});
