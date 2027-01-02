import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getYoutubeCookiesStatus,
  MAX_YTDLP_COOKIES_BYTES,
  readYoutubeCookiesContent,
  withEphemeralYoutubeCookiesFile,
  YoutubeCookiesConfigurationError,
  YTDLP_COOKIES_ENV,
} from "./ytdlp-cookies";

const SAMPLE_NETSCAPE_COOKIES =
  "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1893456000\tCONSENT\tYES+cb\n";

describe("YouTube yt-dlp cookies file validation & ephemeral staging (W2.1)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    delete process.env[YTDLP_COOKIES_ENV];
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pf-yt-cookies-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it("stays disabled when unset and passes null to withEphemeralYoutubeCookiesFile", async () => {
    expect(await getYoutubeCookiesStatus()).toBe("missing");
    expect(await readYoutubeCookiesContent()).toEqual({ configured: false, content: null });

    const observed = await withEphemeralYoutubeCookiesFile(async (cookiesPath) => cookiesPath);
    expect(observed).toBeNull();
  });

  it("reads read-only regular cookie files into a private 0600 ephemeral copy and cleans up on both success and failure", async () => {
    const dir = await makeTempDir();
    const roFile = path.join(dir, "readonly-cookies.txt");
    await fs.writeFile(roFile, SAMPLE_NETSCAPE_COOKIES, "utf8");
    await fs.chmod(roFile, 0o400);
    process.env[YTDLP_COOKIES_ENV] = roFile;

    expect(await getYoutubeCookiesStatus()).toBe("present");

    let observedCopyPath: string | null = null;
    await withEphemeralYoutubeCookiesFile(async (cookiesPath) => {
      observedCopyPath = cookiesPath;
      expect(cookiesPath).not.toBeNull();
      expect(cookiesPath).not.toBe(roFile);
      expect(await fs.readFile(cookiesPath!, "utf8")).toBe(SAMPLE_NETSCAPE_COOKIES);
      const stat = await fs.stat(cookiesPath!);
      expect(stat.mode & 0o077).toBe(0);
      // Simulate yt-dlp saving updated cookies back to the ephemeral copy without touching roFile.
      await fs.appendFile(cookiesPath!, "# yt-dlp-updated\n", "utf8");
    });

    // Source read-only secret stays untouched and ephemeral copy + dir are removed immediately.
    expect(await fs.readFile(roFile, "utf8")).toBe(SAMPLE_NETSCAPE_COOKIES);
    await expect(fs.stat(observedCopyPath!)).rejects.toThrow();
    await expect(fs.stat(path.dirname(observedCopyPath!))).rejects.toThrow();

    // Cleanup also runs when the callback throws.
    let failedCopyPath: string | null = null;
    await expect(
      withEphemeralYoutubeCookiesFile(async (cookiesPath) => {
        failedCopyPath = cookiesPath;
        throw new Error("simulated yt-dlp failure");
      })
    ).rejects.toThrow("simulated yt-dlp failure");
    await expect(fs.stat(failedCopyPath!)).rejects.toThrow();
    await expect(fs.stat(path.dirname(failedCopyPath!))).rejects.toThrow();
  });

  it("fails closed without leaking path or content on symlinks, relative/missing/empty/binary/oversized files", async () => {
    const dir = await makeTempDir();
    const validFile = path.join(dir, "real-cookies.txt");
    await fs.writeFile(validFile, SAMPLE_NETSCAPE_COOKIES, "utf8");

    const symlinkFile = path.join(dir, "symlink-cookies.txt");
    await fs.symlink(validFile, symlinkFile);

    const emptyFile = path.join(dir, "empty.txt");
    await fs.writeFile(emptyFile, "", "utf8");

    const whitespaceFile = path.join(dir, "whitespace.txt");
    await fs.writeFile(whitespaceFile, "   \n\t\n", "utf8");

    const nulBinaryFile = path.join(dir, "binary.txt");
    await fs.writeFile(nulBinaryFile, Buffer.from([0x23, 0x00, 0x41]));

    const oversizedFile = path.join(dir, "oversized.txt");
    await fs.writeFile(oversizedFile, "a".repeat(MAX_YTDLP_COOKIES_BYTES + 1), "utf8");

    const badCandidates = [
      "",
      "relative/cookies.txt",
      `${validFile}\n`,
      path.join(dir, "missing-secret-name.txt"),
      dir,
      symlinkFile,
      emptyFile,
      whitespaceFile,
      nulBinaryFile,
      oversizedFile,
    ];

    for (const candidate of badCandidates) {
      process.env[YTDLP_COOKIES_ENV] = candidate;
      expect(await getYoutubeCookiesStatus()).toBe("invalid");
      let caught: unknown;
      try {
        await readYoutubeCookiesContent();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(YoutubeCookiesConfigurationError);
      expect((caught as YoutubeCookiesConfigurationError).httpStatus).toBe(503);
      if (candidate.length > 3) {
        expect((caught as Error).message).not.toContain(candidate);
      }
    }
  });
});
