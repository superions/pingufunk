import { beforeEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  downloadHlsStream,
  downloadVideo,
  parseYtdlpProgressLine,
  type YtdlpProgressBytes,
} from "@/transports/hls-downloader";
import { getYtdlpPath } from "./env";
import { buildSafeChildEnv } from "./owned-process";
import { ensureYtdlpExists, getConfiguredYtdlpPath, testProxy } from "./ytdlp-binary";

const { spawn, mergeVideoAudio, access, mkdir, unlink, readdir, stat, getSetting } = vi.hoisted(
  () => ({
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
    stat: vi.fn(async (): Promise<{ size: number }> => {
      throw new Error("ENOENT");
    }),
    getSetting: vi.fn(async (_key: string): Promise<string | null> => null),
  })
);
vi.mock("child_process", () => ({ spawn }));
vi.mock("@/transports/ffmpeg", () => ({
  ensureFfmpegExists: vi.fn(async () => true),
  getFfmpegPath: () => "/fixture/ffmpeg",
  mergeVideoAudio,
}));
vi.mock("fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("fs/promises")>()),
  access,
  mkdir,
  unlink,
  readdir,
  stat,
}));
vi.mock("@/lib/settings", () => ({
  getSetting,
  getCredentialSetting: getSetting,
  readLegacySettingRaw: getSetting,
}));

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
  stat.mockReset();
  stat.mockImplementation(async () => {
    throw new Error("ENOENT");
  });
  getSetting.mockReset();
  getSetting.mockImplementation(async () => null);
  vi.stubEnv("PINGUFUNK_YTDLP_PATH", "/fixture/yt-dlp");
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

it("passes authenticated HTTP(S) proxy credentials via child env (never --proxy CLI argv) and rejects socks5 (R1.2)", async () => {
  try {
    getSetting.mockImplementation(async (key: string) =>
      key === "download.proxyUrl" ? "http://user:secretPass@proxy.invalid:8080" : "/fixture/yt-dlp"
    );
    const run = testProxy("https://www.srf.ch", { allowInstall: false });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    const [, args, opts] = spawn.mock.calls[0] as [string, string[], { env?: NodeJS.ProcessEnv }];
    expect(args).toEqual(
      expect.arrayContaining([
        "--ignore-config",
        "--no-plugin-dirs",
        "--no-remote-components",
        "--no-update",
        "--no-cache-dir",
      ])
    );
    expect(args).not.toContain("--proxy");
    expect(args.join(" ")).not.toContain("secretPass");
    expect(opts.env?.HTTPS_PROXY).toBe("http://user:secretPass@proxy.invalid:8080");
    expect(opts.env?.HTTP_PROXY).toBe("http://user:secretPass@proxy.invalid:8080");
    child.emit("close", 0);
    expect(await run).toEqual({ success: true });

    // Scope-specific ORF proxy wins over global fallback and targets ORF test URL.
    vi.stubEnv("PINGUFUNK_PROXY_ORF_URL", "http://at:atPass@at-proxy.invalid:3128");
    const orfRun = testProxy(undefined, { allowInstall: false, scope: "orf" });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    const [, orfArgs, orfOpts] = spawn.mock.calls[1] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv },
    ];
    expect(orfArgs).not.toContain("--proxy");
    expect(orfArgs.slice(-2)).toEqual(["--", "https://on.orf.at"]);
    expect(orfOpts.env?.HTTPS_PROXY).toBe("http://at:atPass@at-proxy.invalid:3128");
    child.emit("close", 0);
    expect(await orfRun).toEqual({ success: true, scope: "orf" });

    // socks5:// is rejected before spawning yt-dlp.
    vi.stubEnv("PINGUFUNK_PROXY_ORF_URL", "socks5://127.0.0.1:1080");
    await expect(testProxy(undefined, { allowInstall: false, scope: "orf" })).rejects.toThrow(
      /Unsupported proxy protocol/
    );
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllEnvs();
  }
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
    expect(args).toEqual(
      expect.arrayContaining([
        "--ignore-config",
        "--no-plugin-dirs",
        "--no-remote-components",
        "--no-update",
        "--no-cache-dir",
      ])
    );
    expect(args[args.indexOf("--downloader-args") + 1]).toBe(
      "ffmpeg_i:-protocol_whitelist https,tls,tcp,crypto"
    );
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

it("parses IEC binary and SI decimal byte sizes in parseYtdlpProgressLine and honestly returns 0/0 on N/A or Unknown", () => {
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  const cases = [
    [
      "[download]  12.3% of ~  1.45GiB at    3.21MiB/s ETA 05:12 (frag 45/365)",
      Math.round(1.45 * gib),
      Math.round(0.123 * Math.round(1.45 * gib)),
    ],
    ["[download]  50.0% of 500.00MiB at 10.00MiB/s ETA 00:25", 500 * mib, 250 * mib],
    ["[download]  50.0% of 500.00MB at 10.00MB/s ETA 00:25", 500_000_000, 250_000_000],
    ["[download]  25.0% of 400.00KiB at 50.00KiB/s ETA 00:06", 400 * 1024, 100 * 1024],
    ["[download]  25.0% of 400.00KB at 50.00KB/s ETA 00:06", 400_000, 100_000],
    ["[download]  50.0% of 2.00GB at 10.00MB/s ETA 01:40", 2_000_000_000, 1_000_000_000],
    [
      "[download]  10.0% of 1.00TiB at 50.00MiB/s ETA 05:00:00",
      1024 ** 4,
      Math.round(0.1 * 1024 ** 4),
    ],
    ["[download]  10.0% of 1.00TB at 50.00MB/s ETA 05:00:00", 1_000_000_000_000, 100_000_000_000],
    ["[download]  50.0% of 512B at 256B/s ETA 00:01", 512, 256],
    [
      "[download] 100% of 1.45GiB in 00:01:23 at 17.89MiB/s",
      Math.round(1.45 * gib),
      Math.round(1.45 * gib),
    ],
    ["[download]  40.0% of N/A at 2.50MiB/s ETA Unknown", 0, 0],
    ["[download]  40.0% of ~ N/A at 2.50MiB/s ETA Unknown", 0, 0],
    ["[download]  60.0% of Unknown at Unknown B/s ETA Unknown", 0, 0],
    ["[download]  60.0% of Unknown B at Unknown B/s ETA Unknown", 0, 0],
    ["[download]  30.0% of ~  Unknown at 1.00MiB/s ETA Unknown", 0, 0],
    ["[download]  30.0% of 0.00B at 1.00MiB/s ETA 00:00", 0, 0],
    ["[download]  50.0% of 999999999999999999TiB at 10.00MiB/s ETA 00:10", 0, 0],
    ["[download]  30.0% of 100XYZ at 1.00MiB/s ETA 00:10", 0, 0],
    ["[download]  50.0% of 500.00MiB/s at 10.00MiB/s ETA 00:25", 0, 0],
    ["[download]  50.0% of 100B2 at 10.00MiB/s ETA 00:25", 0, 0],
    ["[download]  50.0% of 1.50GiB_corrupt at 10.00MiB/s ETA 00:25", 0, 0],
  ] as const;

  for (const [line, expectedTotal, expectedDownloaded] of cases) {
    const parsed = parseYtdlpProgressLine(line);
    expect(parsed).not.toBeNull();
    expect(Number.isNaN(parsed!.totalBytes)).toBe(false);
    expect(Number.isNaN(parsed!.downloadedBytes)).toBe(false);
    expect(parsed!.totalBytes).toBe(expectedTotal);
    expect(parsed!.downloadedBytes).toBe(expectedDownloaded);
  }

  expect(
    parseYtdlpProgressLine("[download] 105.0% of 500.00MiB at 10.00MiB/s ETA 00:00")
  ).toBeNull();
  expect(
    parseYtdlpProgressLine("[download] -5.0% of 500.00MiB at 10.00MiB/s ETA 00:00")
  ).toBeNull();
  expect(parseYtdlpProgressLine("[download]  50.0% of NaNMiB at 10.00MiB/s ETA 00:10")).toBeNull();
  expect(
    parseYtdlpProgressLine("[download]  50.0% of InfinityGiB at 10.00MiB/s ETA 00:10")
  ).toBeNull();
});

it("forwards optional 4th bytes argument from downloadVideo while keeping 3-parameter callers compatible", async () => {
  const fourParamUpdates: Array<[number, string, string, YtdlpProgressBytes | undefined]> = [];
  const done4 = downloadVideo("https://example.org/master.m3u8", {
    outputPath: "/tmp/four-param.mkv",
    onProgress: (percent, speed, eta, bytes) => {
      fourParamUpdates.push([percent, speed, eta, bytes]);
    },
  });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  child.stdout.emit(
    "data",
    Buffer.from(
      "[download]  25.0% of ~  1.45GiB at 4.00MiB/s ETA 04:00 (frag 90/360)\n" +
        "[download]  50.0% of N/A at 2.00MiB/s ETA Unknown\n"
    )
  );
  child.emit("close", 0);
  expect((await done4).success).toBe(true);

  const videoTotal = Math.round(1.45 * 1024 ** 3);
  expect(fourParamUpdates).toEqual([
    [
      25,
      "4.00MiB/s",
      "04:00",
      { downloadedBytes: Math.round(0.25 * videoTotal), totalBytes: videoTotal },
    ],
    [50, "2.00MiB/s", "Unknown", { downloadedBytes: 0, totalBytes: 0 }],
  ]);

  // Existing 3-parameter callback signature remains directly assignable and unaffected.
  const threeParamUpdates: Array<[number, string, string]> = [];
  const legacyCallback = (percent: number, speed: string, eta: string) => {
    threeParamUpdates.push([percent, speed, eta]);
  };
  const done3 = downloadVideo("https://example.org/master.m3u8", {
    outputPath: "/tmp/three-param.mkv",
    onProgress: legacyCallback,
  });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  child.stdout.emit("data", Buffer.from("[download]  75.0% of 500.00MiB at 8.00MiB/s ETA 00:15\n"));
  child.emit("close", 0);
  expect((await done3).success).toBe(true);
  expect(threeParamUpdates).toEqual([[75, "8.00MiB/s", "00:15"]]);
});

it("reports monotonic cumulative downloadedBytes and refined totalBytes across HLS video and audio phases", async () => {
  const videoTotal = Math.round(1.45 * 1024 ** 3);
  const audioTotal = 80 * 1024 ** 2;
  const updates: Array<{
    percent: number;
    downloadedBytes: number;
    totalBytes: number;
    speed: number;
  }> = [];

  const done = downloadHlsStream(
    "https://example.org/master.m3u8",
    "/tmp/hls-bytes.mkv",
    async (percent, downloadedBytes, totalBytes, speed) => {
      updates.push({ percent: Number(percent.toFixed(2)), downloadedBytes, totalBytes, speed });
    }
  );

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  const emitAndSettle = async (line: string, expectedCount: number) => {
    child.stdout.emit("data", Buffer.from(`${line}\n`));
    await vi.waitFor(() => expect(updates).toHaveLength(expectedCount));
  };
  await emitAndSettle("[download]  20.0% of ~  1.45GiB at 4.00MiB/s ETA 04:00 (frag 73/365)", 1);
  await emitAndSettle("[download]  50.0% of ~  1.45GiB at 5.00MiB/s ETA 02:30 (frag 182/365)", 2);
  // Slight downward HLS estimate jitter (>=1% delta so not throttled) must never push downloadedBytes backwards.
  await emitAndSettle("[download]  51.0% of ~  1.38GiB at 5.00MiB/s ETA 02:29 (frag 186/365)", 3);
  await emitAndSettle("[download]  80.0% of ~  1.45GiB at 6.00MiB/s ETA 00:50 (frag 292/365)", 4);
  child.emit("close", 0);

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  await emitAndSettle("[download]  25.0% of ~  80.00MiB at 2.00MiB/s ETA 00:30 (frag 50/200)", 5);
  await emitAndSettle("[download]  75.0% of ~  80.00MiB at 2.50MiB/s ETA 00:10 (frag 150/200)", 6);
  await emitAndSettle("[download] 100.0% of ~  80.00MiB at 2.50MiB/s ETA 00:00 (frag 200/200)", 7);
  child.emit("close", 0);

  expect((await done).success).toBe(true);
  expect(updates).toEqual([
    {
      percent: 17,
      downloadedBytes: Math.round(0.2 * videoTotal),
      totalBytes: videoTotal,
      speed: 4 * 1024 * 1024,
    },
    {
      percent: 42.5,
      downloadedBytes: Math.round(0.5 * videoTotal),
      totalBytes: videoTotal,
      speed: 5 * 1024 * 1024,
    },
    {
      percent: 43.35,
      downloadedBytes: Math.round(0.5 * videoTotal),
      totalBytes: Math.round(1.38 * 1024 ** 3),
      speed: 5 * 1024 * 1024,
    },
    {
      percent: 68,
      downloadedBytes: Math.round(0.8 * videoTotal),
      totalBytes: videoTotal,
      speed: 6 * 1024 * 1024,
    },
    {
      percent: 87.5,
      downloadedBytes: videoTotal + Math.round(0.25 * audioTotal),
      totalBytes: videoTotal + audioTotal,
      speed: 2 * 1024 * 1024,
    },
    {
      percent: 92.5,
      downloadedBytes: videoTotal + Math.round(0.75 * audioTotal),
      totalBytes: videoTotal + audioTotal,
      speed: Math.round(2.5 * 1024 * 1024),
    },
    {
      percent: 95,
      downloadedBytes: videoTotal + audioTotal,
      totalBytes: videoTotal + audioTotal,
      speed: Math.round(2.5 * 1024 * 1024),
    },
    {
      percent: 100,
      downloadedBytes: videoTotal + audioTotal,
      totalBytes: videoTotal + audioTotal,
      speed: 0,
    },
  ]);
  for (let i = 1; i < updates.length; i++) {
    expect(updates[i].downloadedBytes).toBeGreaterThanOrEqual(updates[i - 1].downloadedBytes);
    expect(updates[i].totalBytes).toBeGreaterThanOrEqual(updates[i].downloadedBytes);
  }
  // Remaining bytes count down to zero across audio phase instead of sitting at 0 MB throughout.
  expect(updates[4].totalBytes - updates[4].downloadedBytes).toBe(60 * 1024 ** 2);
  expect(updates[5].totalBytes - updates[5].downloadedBytes).toBe(20 * 1024 ** 2);
  expect(updates[7].totalBytes - updates[7].downloadedBytes).toBe(0);
});

it("keeps downloadedBytes and totalBytes honestly at 0 when HLS yt-dlp lines report N/A or Unknown", async () => {
  // Even if the temp video file exists on disk, N/A/Unknown across both phases must not fabricate totals.
  stat.mockResolvedValue({ size: 1_500_000_000 });
  const updates: Array<[number, number, number, number]> = [];
  const done = downloadHlsStream(
    "https://example.org/master.m3u8",
    "/tmp/hls-unknown.mkv",
    async (percent, downloadedBytes, totalBytes, speed) => {
      updates.push([Number(percent.toFixed(2)), downloadedBytes, totalBytes, speed]);
    }
  );

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  child.stdout.emit(
    "data",
    Buffer.from("[download]  40.0% of N/A at 3.00MiB/s ETA Unknown (frag 40/100)\n")
  );
  child.emit("close", 0);

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  child.stdout.emit(
    "data",
    Buffer.from("[download]  50.0% of Unknown at 1.00MiB/s ETA Unknown (frag 50/100)\n")
  );
  child.emit("close", 0);

  expect((await done).success).toBe(true);
  expect(updates).toEqual([
    [34, 0, 0, 3 * 1024 * 1024],
    [90, 0, 0, 1024 * 1024],
    [100, 0, 0, 0],
  ]);
  for (const [, downloaded, total] of updates) {
    expect(Number.isNaN(downloaded)).toBe(false);
    expect(Number.isNaN(total)).toBe(false);
  }
});

it("uses measured completed video file size from fs.stat as audio phase offset when larger than last estimate", async () => {
  const measuredVideoBytes = Math.round(1.52 * 1024 ** 3);
  const measuredFinalBytes = measuredVideoBytes + 82 * 1024 ** 2;
  const audioTotal = 80 * 1024 ** 2;
  stat
    .mockResolvedValueOnce({ size: measuredVideoBytes })
    .mockResolvedValueOnce({ size: measuredFinalBytes });

  const updates: Array<[number, number, number]> = [];
  const done = downloadHlsStream(
    "https://example.org/master.m3u8",
    "/tmp/hls-measured.mkv",
    async (percent, downloadedBytes, totalBytes) => {
      updates.push([Number(percent.toFixed(2)), downloadedBytes, totalBytes]);
    }
  );

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  child.stdout.emit(
    "data",
    Buffer.from("[download]  80.0% of ~  1.45GiB at 4.00MiB/s ETA 00:40 (frag 292/365)\n")
  );
  child.emit("close", 0);

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  child.stdout.emit(
    "data",
    Buffer.from("[download]  50.0% of ~  80.00MiB at 2.00MiB/s ETA 00:20 (frag 100/200)\n")
  );
  child.emit("close", 0);

  expect((await done).success).toBe(true);
  expect(updates[1]).toEqual([
    90,
    measuredVideoBytes + Math.round(0.5 * audioTotal),
    measuredVideoBytes + audioTotal,
  ]);
  expect(updates[2]).toEqual([100, measuredFinalBytes, measuredFinalBytes]);
});

it("holds videoCompletedBytes during N/A audio phase, adds measured video size when video reports N/A, and stays monotonic with secondaryAudio", async () => {
  const videoTotal = Math.round(1.0 * 1024 ** 3);
  const audioTotal = 80 * 1024 ** 2;

  // Case A: Known video size followed by N/A + Unknown during audio phase holds videoCompletedBytes.
  const holdUpdates: Array<[number, number, number]> = [];
  const doneHold = downloadHlsStream(
    "https://example.org/master.m3u8",
    "/tmp/hls-audio-na.mkv",
    async (percent, downloadedBytes, totalBytes) => {
      holdUpdates.push([Number(percent.toFixed(2)), downloadedBytes, totalBytes]);
    }
  );
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  child.stdout.emit(
    "data",
    Buffer.from("[download]  60.0% of ~  1.00GiB at 4.00MiB/s ETA 01:00 (frag 60/100)\n")
  );
  child.emit("close", 0);

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  child.stdout.emit(
    "data",
    Buffer.from(
      "[download]  40.0% of N/A at 2.00MiB/s ETA Unknown\n" +
        "[download]  80.0% of Unknown at 2.00MiB/s ETA Unknown\n"
    )
  );
  child.emit("close", 0);

  expect((await doneHold).success).toBe(true);
  expect(holdUpdates).toEqual([
    [51, Math.round(0.6 * videoTotal), videoTotal],
    [89, videoTotal, videoTotal],
    [93, videoTotal, videoTotal],
    [100, videoTotal, videoTotal],
  ]);

  // Case B: Video reports N/A (fs.stat measures actual disk bytes), followed by known audio + secondaryAudio.
  const measuredVideo = 900 * 1024 ** 2;
  const measuredMerged = measuredVideo + audioTotal + 40 * 1024 ** 2;
  stat
    .mockResolvedValueOnce({ size: measuredVideo })
    .mockResolvedValueOnce({ size: measuredMerged });

  const mixedUpdates: Array<[number, number, number]> = [];
  const doneMixed = downloadHlsStream(
    "https://example.org/master.m3u8",
    "/tmp/hls-video-na-secondary.mkv",
    async (percent, downloadedBytes, totalBytes) => {
      mixedUpdates.push([Number(percent.toFixed(2)), downloadedBytes, totalBytes]);
    },
    "mkv",
    undefined,
    undefined,
    { url: "https://example.org/audio-de.m3u8", language: "deu" },
    { url: "https://example.org/audio-en.m3u8", language: "eng", title: "Originalton" }
  );

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));
  child.stdout.emit("data", Buffer.from("[download]  50.0% of N/A at 3.00MiB/s ETA Unknown\n"));
  child.emit("close", 0);

  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(4));
  child.stdout.emit(
    "data",
    Buffer.from(
      "[download]  50.0% of ~  80.00MiB at 2.00MiB/s ETA 00:20\n" +
        "[download] 100.0% of ~  80.00MiB at 2.00MiB/s ETA 00:00\n"
    )
  );
  child.emit("close", 0);

  // Secondary audio download (3rd spawn for this downloadHlsStream call)
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(5));
  child.emit("close", 0);

  expect((await doneMixed).success).toBe(true);
  expect(mixedUpdates).toEqual([
    [42.5, 0, 0],
    [90, measuredVideo + Math.round(0.5 * audioTotal), measuredVideo + audioTotal],
    [95, measuredVideo + audioTotal, measuredVideo + audioTotal],
    [100, measuredMerged, measuredMerged],
  ]);
  for (let i = 1; i < mixedUpdates.length; i++) {
    expect(mixedUpdates[i][1]).toBeGreaterThanOrEqual(mixedUpdates[i - 1][1]);
    expect(mixedUpdates[i][2]).toBeGreaterThanOrEqual(mixedUpdates[i][1]);
  }
});

it("resolves yt-dlp exclusively from PINGUFUNK_YTDLP_PATH, places -- before URLs, and strips secrets from spawned child env", async () => {
  vi.stubEnv("DATABASE_URL", "postgresql://user:supersecret@db.internal:5432/pingufunk");
  vi.stubEnv("PINGUFUNK_API_KEY", "secret-api-key-123");
  vi.stubEnv("PINGUFUNK_YTDLP_PATH", "/custom/bin/yt-dlp");
  try {
    expect(getYtdlpPath()).toBe("/custom/bin/yt-dlp");
    expect(await getConfiguredYtdlpPath()).toBe("/custom/bin/yt-dlp");

    const safeEnv = buildSafeChildEnv({
      PATH: "/usr/bin",
      TZ: "Europe/Berlin",
      DATABASE_URL: "postgresql://secret",
      PINGUFUNK_API_KEY: "secret-key",
      PINGUFUNK_ARR_QA_YOUTUBE: "1",
      PINGUFUNK_MEDIA_QA_OWNER: "123-456",
    });
    expect(safeEnv.PATH).toBe("/usr/bin");
    expect(safeEnv.TZ).toBe("Europe/Berlin");
    expect(safeEnv.DATABASE_URL).toBeUndefined();
    expect(safeEnv.PINGUFUNK_API_KEY).toBeUndefined();
    expect(safeEnv.PINGUFUNK_ARR_QA_YOUTUBE).toBe("1");
    expect(safeEnv.PINGUFUNK_MEDIA_QA_OWNER).toBe("123-456");

    const untrustedQaEnv = buildSafeChildEnv({
      PINGUFUNK_ARR_QA_YOUTUBE: "1",
      PINGUFUNK_MEDIA_QA_OWNER: "invalid-owner",
    });
    expect(untrustedQaEnv.PINGUFUNK_ARR_QA_YOUTUBE).toBeUndefined();
    expect(untrustedQaEnv.PINGUFUNK_MEDIA_QA_OWNER).toBeUndefined();

    const targetUrl = "https://example.org/-leading-dash.m3u8";
    const done = downloadVideo(targetUrl, { outputPath: "/tmp/out.mkv" });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    const [cmd, args, opts] = spawn.mock.calls[0] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv },
    ];
    expect(cmd).toBe("/custom/bin/yt-dlp");
    expect(args.slice(-2)).toEqual(["--", targetUrl]);
    expect(opts.env?.DATABASE_URL).toBeUndefined();
    expect(opts.env?.PINGUFUNK_API_KEY).toBeUndefined();
    child.emit("close", 0);
    expect((await done).success).toBe(true);

    getSetting.mockImplementation(async (key: string) =>
      key === "download.proxyUrl" ? "http://proxy.internal:8080" : null
    );
    const proxyRun = testProxy("https://www.srf.ch", { allowInstall: false });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    const [, proxyArgs, proxyOpts] = spawn.mock.calls[1] as [
      string,
      string[],
      { env?: NodeJS.ProcessEnv },
    ];
    expect(proxyArgs.slice(-2)).toEqual(["--", "https://www.srf.ch"]);
    expect(proxyOpts.env?.DATABASE_URL).toBeUndefined();
    expect(proxyOpts.env?.PINGUFUNK_API_KEY).toBeUndefined();
    child.emit("close", 0);
    expect(await proxyRun).toEqual({ success: true });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("passes --socket-timeout 30 and coalesces 500 rapid yt-dlp progress lines via single-flight latest-wins (P1.4)", async () => {
  const reported: number[] = [];
  const onProgress = vi.fn(async (percent: number) => {
    reported.push(percent);
    // Simulate a slow DB progress write (~5ms) while hundreds of stdout lines arrive.
    await new Promise((resolve) => setTimeout(resolve, 5));
  });

  const done = downloadVideo("https://example.org/burst.m3u8", {
    outputPath: "/tmp/burst.mkv",
    onProgress,
  });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));

  const [, args] = spawn.mock.calls[0] as [string, string[]];
  const socketIdx = args.indexOf("--socket-timeout");
  expect(socketIdx).toBeGreaterThan(-1);
  expect(args[socketIdx + 1]).toBe("30");

  // Emit 500 rapid progress lines (0.2% .. 100.0%) within a single burst.
  const lines = Array.from({ length: 500 }, (_, idx) => {
    const pct = ((idx + 1) * 0.2).toFixed(1);
    return `[download] ${pct.padStart(5, " ")}% of 1.00GiB at 10.00MiB/s ETA 00:10\n`;
  }).join("");
  child.stdout.emit("data", Buffer.from(lines));
  child.emit("close", 0);

  expect((await done).success).toBe(true);
  // Single-flight latest-wins must avoid a 500-write backlog while still reporting first & final reading.
  expect(reported.length).toBeLessThanOrEqual(5);
  expect(reported[0]).toBe(0.2);
  expect(reported[reported.length - 1]).toBe(100);
});

it("runs exactly 1 yt-dlp transfer without FFmpeg merge for verified muxed HLS streams and fires onMuxStart for demuxed streams (R4.3)", async () => {
  const muxedDone = downloadHlsStream(
    "https://srf-vod.akamaized.net/muxed.m3u8",
    "/tmp/srf-muxed.mkv",
    undefined,
    "mkv",
    720,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "srf",
    { muxedSingleStream: true }
  );
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  const [, muxedArgs] = spawn.mock.calls[0] as [string, string[]];
  expect(muxedArgs[muxedArgs.indexOf("-o") + 1]).toBe("/tmp/srf-muxed.mkv");
  expect(muxedArgs[muxedArgs.indexOf("-f") + 1]).toContain("best[height<=720]");
  child.emit("close", 0);

  expect(await muxedDone).toEqual({ success: true, outputPath: "/tmp/srf-muxed.mkv" });
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(mergeVideoAudio).not.toHaveBeenCalled();

  // Demuxed HLS stream invokes onMuxStart right before mergeVideoAudio runs.
  spawn.mockClear();
  const events: string[] = [];
  mergeVideoAudio.mockImplementationOnce(async (_v, _a, outputPath) => {
    events.push("merge");
    return { success: true, outputPath };
  });
  const demuxedDone = downloadHlsStream(
    "https://cdn.example.org/master.m3u8",
    "/tmp/demuxed.mkv",
    undefined,
    "mkv",
    undefined,
    undefined,
    { url: "https://cdn.example.org/de.m3u8", language: "de" },
    undefined,
    undefined,
    undefined,
    undefined,
    {
      onMuxStart: async () => {
        events.push("converting");
      },
    }
  );
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  child.emit("close", 0);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  child.emit("close", 0);

  expect((await demuxedDone).success).toBe(true);
  expect(events).toEqual(["converting", "merge"]);
});

it("fails closed on symlinked PINGUFUNK_YOUTUBE_COOKIES_FILE, injects valid cookies/PO-token/pacing, and retries HTTP 429 with backoff (R5.2)", async () => {
  const realFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const os = await import("node:os");
  const pathMod = await import("node:path");
  const { buildYoutubeExtractorArgs, resolveYoutubeCookiesFile, YoutubeCookiesConfigurationError } =
    await import("./youtube-auth");
  const { readYoutubeMetadata } = await import("@/sources/youtube/metadata");
  const { youtubeInput } = await import("./youtube-catalogue");

  const tempDir = await realFs.mkdtemp(pathMod.join(os.tmpdir(), "pf-yt-cookies-"));
  try {
    const validCookiePath = pathMod.join(tempDir, "cookies.txt");
    const emptyCookiePath = pathMod.join(tempDir, "empty.txt");
    const symlinkCookiePath = pathMod.join(tempDir, "symlink.txt");
    await realFs.writeFile(
      validCookiePath,
      "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tsynth\n"
    );
    await realFs.writeFile(emptyCookiePath, "");
    await realFs.symlink(validCookiePath, symlinkCookiePath);

    // Symlink fails closed BEFORE spawning yt-dlp.
    vi.stubEnv("PINGUFUNK_YOUTUBE_COOKIES_FILE", symlinkCookiePath);
    await expect(resolveYoutubeCookiesFile()).rejects.toBeInstanceOf(
      YoutubeCookiesConfigurationError
    );
    await expect(
      readYoutubeMetadata(youtubeInput("abcdefghijk"), 0, new AbortController().signal, false, true)
    ).rejects.toBeInstanceOf(YoutubeCookiesConfigurationError);
    expect(spawn).not.toHaveBeenCalled();

    // Empty file and directory also fail closed.
    vi.stubEnv("PINGUFUNK_YOUTUBE_COOKIES_FILE", emptyCookiePath);
    await expect(resolveYoutubeCookiesFile()).rejects.toBeInstanceOf(
      YoutubeCookiesConfigurationError
    );
    vi.stubEnv("PINGUFUNK_YOUTUBE_COOKIES_FILE", tempDir);
    await expect(resolveYoutubeCookiesFile()).rejects.toBeInstanceOf(
      YoutubeCookiesConfigurationError
    );

    // Regular non-symlink cookies file + PO-token + 429 backoff retry -> succeeds on attempt 2.
    vi.stubEnv("PINGUFUNK_YOUTUBE_COOKIES_FILE", validCookiePath);
    vi.stubEnv("PINGUFUNK_YOUTUBE_PO_TOKEN", "synthetic-po-token-123");
    expect(buildYoutubeExtractorArgs("synthetic-po-token-123")).toBe(
      "youtube:lang=de;po_token=web.gvs+synthetic-po-token-123"
    );

    const delays: number[] = [];
    const child1 = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    const child2 = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    spawn.mockReturnValueOnce(child1).mockReturnValueOnce(child2);

    const pending = readYoutubeMetadata(
      youtubeInput("abcdefghijk"),
      0,
      new AbortController().signal,
      false,
      true,
      {
        backoffBaseMs: 250,
        sleep: async (ms) => {
          delays.push(ms);
        },
      }
    );

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    const [, firstArgs] = spawn.mock.calls[0] as [string, string[]];
    expect(firstArgs[firstArgs.indexOf("--cookies") + 1]).toBe(validCookiePath);
    expect(firstArgs[firstArgs.indexOf("--extractor-args") + 1]).toBe(
      "youtube:lang=de;po_token=web.gvs+synthetic-po-token-123"
    );
    expect(firstArgs[firstArgs.indexOf("--sleep-requests") + 1]).toBe("0.75");

    child1.stderr.emit(
      "data",
      Buffer.from("ERROR: unable to download video data: HTTP Error 429: Too Many Requests\n")
    );
    child1.emit("close", 1);

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    child2.stdout.emit("data", Buffer.from(JSON.stringify({ id: "abcdefghijk", ok: true })));
    child2.emit("close", 0);

    expect(await pending).toEqual({ id: "abcdefghijk", ok: true });
    expect(delays).toEqual([250]);
  } finally {
    vi.unstubAllEnvs();
    await realFs.rm(tempDir, { recursive: true, force: true });
  }
});
