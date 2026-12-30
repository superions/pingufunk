import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assertSufficientDiskSpace,
  releaseDiskSpaceReservation,
  reserveDiskSpace,
  resetDiskSpaceReservationsForTests,
  setStatfsImplementationForTests,
} from "./disk-space";
import { moveIntoJobDir } from "./download-completion";
import { downloadFile } from "@/transports/download-transfer";
import { SourceDownloadError } from "@/lib/download-failure";

function fakeStatfs(freeBytes: number) {
  const bsize = 4096;
  return async () => ({
    bsize,
    bavail: Math.floor(freeBytes / bsize),
  });
}

describe("multi-stage disk-space guard & atomic cross-FS move (R4.1)", () => {
  let rootDir: string | undefined;
  let server: Server | undefined;

  beforeEach(() => {
    resetDiskSpaceReservationsForTests();
    setStatfsImplementationForTests(null);
  });

  afterEach(async () => {
    resetDiskSpaceReservationsForTests();
    setStatfsImplementationForTests(null);
    vi.restoreAllMocks();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    if (rootDir) {
      rmSync(rootDir, { recursive: true, force: true });
      rootDir = undefined;
    }
  });

  it("aborts a 5 GB download immediately upon Content-Length when only 1 GB is free", async () => {
    rootDir = mkdtempSync(path.join(tmpdir(), "pf-disk-5gb-"));
    const tempDir = path.join(rootDir, "temp");
    mkdirSync(tempDir, { recursive: true });
    const destPath = path.join(tempDir, "huge.mp4");

    // 1 GB free on temp filesystem
    setStatfsImplementationForTests(fakeStatfs(1024 * 1024 * 1024));

    let bodyChunksSent = 0;
    server = createServer((_req, res) => {
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": String(5 * 1024 * 1024 * 1024), // 5 GB
      });
      bodyChunksSent++;
      res.write(Buffer.alloc(16 * 1024, 0xaa));
      // Hold open; client must abort immediately after Content-Length check without streaming 5 GB.
      res.end();
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    // Stage 1: unknown size (0) passes with 1 GB free (> 512 MiB min headroom).
    await reserveDiskSpace("job-5gb", [tempDir], 0);

    // Stage 2: downloadFile invokes injected reserveDiskSpace as soon as Content-Length=5GB arrives.
    const failure = await downloadFile(
      `http://127.0.0.1:${port}/huge.mp4`,
      destPath,
      undefined,
      undefined,
      {
        retryDelaysMs: [],
        lookupHost: async () => [{ address: "127.0.0.1", family: 4 }],
        reserveDiskSpace: (bytes) => reserveDiskSpace("job-5gb", [tempDir], bytes),
      }
    );

    expect(failure).not.toBeNull();
    expect(failure?.reason).toBe("insufficient_disk_space");
    expect(failure?.code).toBe("ENOSPC");
    expect(failure?.writtenBytes).toBe(0);
    expect(bodyChunksSent).toBe(1);
    expect(existsSync(destPath)).toBe(false);
  });

  it("prevents two parallel 400 MB jobs from overbooking 700 MB free space and unlocks after release", async () => {
    const MB = 1024 * 1024;
    const targetDir = "/synthetic/shared-mount";
    setStatfsImplementationForTests(fakeStatfs(700 * MB));

    // Job 1 reserves 400 MB (multiplier 1.0, minFreeBytes 0 for exact boundary proof) -> succeeds.
    await expect(
      reserveDiskSpace("job-a", [targetDir], 400 * MB, { multiplier: 1, minFreeBytes: 0 })
    ).resolves.toBeUndefined();

    // Job 1 upgrading its own reservation from 400 MB to 500 MB does NOT double-count itself.
    await expect(
      reserveDiskSpace("job-a", [targetDir], 500 * MB, { multiplier: 1, minFreeBytes: 0 })
    ).resolves.toBeUndefined();

    // Job 2 trying to reserve 400 MB concurrently sees only 200 MB remaining -> fails closed!
    await expect(
      reserveDiskSpace("job-b", [targetDir], 400 * MB, { multiplier: 1, minFreeBytes: 0 })
    ).rejects.toThrow(SourceDownloadError);

    // Releasing Job 1 frees the reservation so Job 2 can now succeed.
    releaseDiskSpaceReservation("job-a");
    await expect(
      reserveDiskSpace("job-b", [targetDir], 400 * MB, { multiplier: 1, minFreeBytes: 0 })
    ).resolves.toBeUndefined();
  });

  it("fails closed when statfs throws and enforces 2x buffer before remux / cross-FS copy", async () => {
    const MB = 1024 * 1024;
    setStatfsImplementationForTests(async () => {
      throw Object.assign(new Error("EIO: filesystem unavailable"), { code: "EIO" });
    });

    await expect(assertSufficientDiskSpace(["/synthetic/unreadable"], 10 * MB)).rejects.toThrow(
      "Disk space check unavailable"
    );

    // 2x check: 400 MB file with 750 MB free fails 2x check (needs 800 MB) even with minFreeBytes=0.
    setStatfsImplementationForTests(fakeStatfs(750 * MB));
    await expect(
      assertSufficientDiskSpace(["/synthetic/remux"], 400 * MB, {
        multiplier: 2,
        minFreeBytes: 0,
      })
    ).rejects.toThrow("Insufficient disk space");

    setStatfsImplementationForTests(fakeStatfs(850 * MB));
    await expect(
      assertSufficientDiskSpace(["/synthetic/remux"], 400 * MB, {
        multiplier: 2,
        minFreeBytes: 0,
      })
    ).resolves.toBeUndefined();
  });

  it("copies cross-FS moves via a private .tmp file + atomic rename and leaves zero corrupt target on copy error", async () => {
    rootDir = mkdtempSync(path.join(tmpdir(), "pf-crossfs-"));
    const tempJobDir = path.join(rootDir, "temp", "job-1");
    const completeBase = path.join(rootDir, "complete");
    const categoryDir = path.join(completeBase, "sonarr");
    const completeJobDir = path.join(categoryDir, "job-1");
    mkdirSync(tempJobDir, { recursive: true });
    mkdirSync(completeJobDir, { recursive: true });

    const sourcePath = path.join(tempJobDir, "Episode.mkv");
    const targetPath = path.join(completeJobDir, "Episode.mkv");
    writeFileSync(sourcePath, "synthetic-media-payload");

    // Generous synthetic disk space so 2x check passes.
    setStatfsImplementationForTests(fakeStatfs(10 * 1024 * 1024 * 1024));

    // Simulate EXDEV on fs.link + ENOSPC during copyFile -> targetPath & .tmp-* MUST NOT remain!
    const exdev = Object.assign(new Error("EXDEV: cross-device link"), { code: "EXDEV" });
    const failingCopy = vi.fn(async (_src: unknown, dest: unknown) => {
      // Simulate partial write before ENOSPC failure
      writeFileSync(String(dest), "corrupt-partial");
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    });

    await expect(
      moveIntoJobDir(
        sourcePath,
        targetPath,
        tempJobDir,
        completeBase,
        categoryDir,
        completeJobDir,
        "job-1",
        {
          link: async () => {
            throw exdev;
          },
          copyFile: failingCopy as unknown as typeof fsPromises.copyFile,
          rename: fsPromises.rename,
        }
      )
    ).rejects.toThrow("ENOSPC");

    expect(existsSync(targetPath)).toBe(false);
    expect(readdirSync(completeJobDir)).toEqual([]);
    expect(existsSync(sourcePath)).toBe(true); // source preserved on failed move!

    // With real copyFile + EXDEV on link -> atomic .tmp copy + rename succeeds cleanly.
    const renamedPairs: Array<[string, string]> = [];
    await moveIntoJobDir(
      sourcePath,
      targetPath,
      tempJobDir,
      completeBase,
      categoryDir,
      completeJobDir,
      "job-1",
      {
        link: async () => {
          throw exdev;
        },
        copyFile: fsPromises.copyFile,
        rename: async (src, dst) => {
          renamedPairs.push([String(src), String(dst)]);
          await fsPromises.rename(src, dst);
        },
      }
    );

    expect(renamedPairs).toHaveLength(1);
    expect(renamedPairs[0][0]).toMatch(/\.tmp-[0-9a-f-]+$/);
    expect(renamedPairs[0][1]).toBe(targetPath);
    expect(existsSync(targetPath)).toBe(true);
    expect(existsSync(sourcePath)).toBe(false);
  });
});
