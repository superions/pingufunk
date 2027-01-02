import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, getConfiguredYtdlpPathMock, getYtdlpProxyUrlMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  getConfiguredYtdlpPathMock: vi.fn<() => Promise<string>>(),
  getYtdlpProxyUrlMock: vi.fn<() => Promise<string | null>>(),
}));

vi.mock("child_process", () => ({
  spawn: spawnMock,
}));

vi.mock("@/lib/ytdlp-binary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ytdlp-binary")>()),
  getConfiguredYtdlpPath: getConfiguredYtdlpPathMock,
  getYtdlpProxyUrl: getYtdlpProxyUrlMock,
}));

import { buildBaseYtdlpArgs } from "@/lib/ytdlp-binary";
import { YoutubeCookiesConfigurationError, YTDLP_COOKIES_ENV } from "@/lib/ytdlp-cookies";
import { youtubeInput } from "@/lib/youtube-catalogue";
import { readYoutubeMetadata } from "./metadata";

function createFakeChild(stdoutJson: unknown, exitCode = 0) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    pid: number;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 99999;
  child.kill = vi.fn();
  queueMicrotask(() => {
    child.stdout.emit("data", Buffer.from(JSON.stringify(stdoutJson), "utf8"));
    child.emit("close", exitCode);
  });
  return child;
}

describe("readYoutubeMetadata cookies scoping (W2.1)", () => {
  const tempDirs: string[] = [];
  let fakeBinary: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    delete process.env[YTDLP_COOKIES_ENV];
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pf-yt-meta-test-"));
    tempDirs.push(dir);
    fakeBinary = path.join(dir, "yt-dlp");
    await fs.writeFile(fakeBinary, "#!/bin/sh\n", "utf8");
    getConfiguredYtdlpPathMock.mockResolvedValue(fakeBinary);
    getYtdlpProxyUrlMock.mockResolvedValue(null);
  });

  afterEach(async () => {
    delete process.env[YTDLP_COOKIES_ENV];
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("never includes --cookies in shared buildBaseYtdlpArgs or when PINGUFUNK_YTDLP_COOKIES_FILE is unset", async () => {
    expect(buildBaseYtdlpArgs()).not.toContain("--cookies");

    spawnMock.mockImplementationOnce(() => createFakeChild({ id: "abcdefghijk" }));
    const res = await readYoutubeMetadata(
      youtubeInput("abcdefghijk"),
      0,
      new AbortController().signal,
      false,
      true
    );
    expect(res).toEqual({ id: "abcdefghijk" });
    const passedArgs = spawnMock.mock.calls[0]?.[1] as string[];
    expect(passedArgs).not.toContain("--cookies");
  });

  it("passes an ephemeral --cookies copy strictly to YouTube metadata calls and removes it afterwards", async () => {
    const dir = tempDirs[0]!;
    const sourceCookies = path.join(dir, "youtube_cookies.txt");
    const cookieBody = ".youtube.com\tTRUE\t/\tTRUE\t1893456000\tSID\tsynthetic-cookie-value\n";
    await fs.writeFile(sourceCookies, cookieBody, "utf8");
    process.env[YTDLP_COOKIES_ENV] = sourceCookies;

    let observedEphemeralPath: string | null = null;
    let observedContent = "";
    spawnMock.mockImplementationOnce((_bin: string, args: string[]) => {
      const idx = args.indexOf("--cookies");
      expect(idx).toBeGreaterThan(-1);
      observedEphemeralPath = args[idx + 1] ?? null;
      expect(observedEphemeralPath).not.toBe(sourceCookies);
      observedContent = readFileSync(observedEphemeralPath!, "utf8");
      return createFakeChild({ id: "abcdefghijk" });
    });

    const res = await readYoutubeMetadata(
      youtubeInput("abcdefghijk"),
      0,
      new AbortController().signal,
      false,
      true
    );
    expect(res).toEqual({ id: "abcdefghijk" });
    expect(observedEphemeralPath).toBeTruthy();
    expect(observedContent).toBe(cookieBody);
    await expect(fs.stat(observedEphemeralPath!)).rejects.toThrow();
  });

  it("fails closed before spawning yt-dlp when PINGUFUNK_YTDLP_COOKIES_FILE is invalid", async () => {
    process.env[YTDLP_COOKIES_ENV] = "/nonexistent/invalid-cookies.txt";
    await expect(
      readYoutubeMetadata(youtubeInput("abcdefghijk"), 0, new AbortController().signal, false, true)
    ).rejects.toBeInstanceOf(YoutubeCookiesConfigurationError);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
