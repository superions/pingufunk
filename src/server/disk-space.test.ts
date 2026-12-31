import { afterEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import path from "node:path";
import { SourceDownloadError } from "@/lib/download-failure";

const fsControl = vi.hoisted(() => ({
  linkMode: "real" as "real" | "exdev-cross-dir" | "eperm-all",
  linkCalls: [] as Array<[string, string]>,
  renameCalls: [] as Array<[string, string]>,
}));

vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  return {
    ...actual,
    link: vi.fn(async (existingPath: string, newPath: string) => {
      fsControl.linkCalls.push([String(existingPath), String(newPath)]);
      if (fsControl.linkMode === "eperm-all") {
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      }
      if (
        fsControl.linkMode === "exdev-cross-dir" &&
        path.dirname(String(existingPath)) !== path.dirname(String(newPath))
      ) {
        throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
      }
      return actual.link(existingPath, newPath);
    }),
    rename: vi.fn(async (oldPath: string, newPath: string) => {
      fsControl.renameCalls.push([String(oldPath), String(newPath)]);
      return actual.rename(oldPath, newPath);
    }),
  };
});

import * as fs from "fs/promises";
import { releaseDiskSpace, reserveDiskSpace, setStatfsImplementationForTests } from "./disk-space";
import { moveIntoJobDir } from "./download-completion";

const cleanupDirs: string[] = [];

afterEach(async () => {
  fsControl.linkMode = "real";
  fsControl.linkCalls.length = 0;
  fsControl.renameCalls.length = 0;
  setStatfsImplementationForTests(null);
  vi.restoreAllMocks();
  await Promise.all(
    cleanupDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

describe("disk-space reservations and fail-closed statfs", () => {
  it("tracks concurrent job reservations process-wide and frees headroom on release", async () => {
    const MiB = 1024 * 1024;
    // 1000 MiB free; base headroom is 512 MiB -> 488 MiB available for reservations (*1.2).
    setStatfsImplementationForTests(async () => ({
      bavail: 1000,
      bsize: MiB,
    }));

    // Job 1 reserves 350 MiB -> ceil(350 * 1.2) = 420 MiB + 512 MiB = 932 MiB <= 1000 MiB (ok).
    await reserveDiskSpace("job-1", ["/tmp/stage", "/tmp/complete"], 350 * MiB);

    // Updating the same job ID replaces its own reservation rather than double-counting.
    await reserveDiskSpace("job-1", ["/tmp/stage", "/tmp/complete"], 360 * MiB);

    // Job 2 trying to reserve 100 MiB needs 120 + 432 + 512 = 1064 MiB > 1000 MiB -> rejected!
    await expect(
      reserveDiskSpace("job-2", ["/tmp/stage", "/tmp/complete"], 100 * MiB)
    ).rejects.toThrow(new SourceDownloadError("Insufficient disk space"));

    // Once job-1 finishes/fails and releases its reservation, job-2 succeeds.
    releaseDiskSpace("job-1");
    await expect(
      reserveDiskSpace("job-2", ["/tmp/stage", "/tmp/complete"], 100 * MiB)
    ).resolves.toBeUndefined();
    releaseDiskSpace("job-2");
  });

  it("serializes concurrent reserveDiskSpace calls to prevent async TOCTOU overcommitment", async () => {
    const MiB = 1024 * 1024;
    // 1000 MiB free: one 350 MiB job fits (420 + 512 = 932 MiB), two concurrently do NOT (1352 MiB).
    setStatfsImplementationForTests(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { bavail: 1000, bsize: MiB };
    });

    const results = await Promise.allSettled([
      reserveDiskSpace("parallel-a", ["/tmp/stage"], 350 * MiB),
      reserveDiskSpace("parallel-b", ["/tmp/stage"], 350 * MiB),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toEqual(
      new SourceDownloadError("Insufficient disk space")
    );
    releaseDiskSpace("parallel-a");
    releaseDiskSpace("parallel-b");
  });

  it("fails closed on real statfs errors (EIO/ENOENT) and skips only unsupported FS codes", async () => {
    for (const code of ["EIO", "ENOENT", "EACCES"]) {
      setStatfsImplementationForTests(async () => {
        const err = new Error(`statfs failed: ${code}`) as NodeJS.ErrnoException;
        err.code = code;
        throw err;
      });
      await expect(reserveDiskSpace("job-err", ["/tmp/stage"], 1024)).rejects.toThrow(
        new SourceDownloadError("Unable to verify free disk space")
      );
    }

    for (const code of ["ENOSYS", "ENOTSUP", "EOPNOTSUPP"]) {
      setStatfsImplementationForTests(async () => {
        const err = new Error(`unsupported: ${code}`) as NodeJS.ErrnoException;
        err.code = code;
        throw err;
      });
      await expect(reserveDiskSpace("job-skip", ["/tmp/stage"], 1024)).resolves.toBeUndefined();
      releaseDiskSpace("job-skip");
    }
  });
});

describe("moveIntoJobDir cross-filesystem atomic fallback", () => {
  it("stages to a hidden sibling temp file and publishes via same-FS hardlink on EXDEV without overwriting existing targets", async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "pf-move-exdev-"));
    cleanupDirs.push(root);
    const completeRoot = path.join(root, "complete");
    const categoryDir = path.join(completeRoot, "sonarr");
    const completeJobDir = path.join(categoryDir, "Show.S01E01-job1");
    const tempJobDir = path.join(root, "incomplete", "Show.S01E01-job1");
    await fs.mkdir(tempJobDir, { recursive: true });
    await fs.mkdir(categoryDir, { recursive: true });

    const staged = path.join(tempJobDir, "Show.S01E01.mkv");
    const finalPath = path.join(completeJobDir, "Show.S01E01.mkv");
    await fs.writeFile(staged, "complete-mkv-payload");

    fsControl.linkMode = "exdev-cross-dir";
    await moveIntoJobDir(staged, finalPath, tempJobDir, completeRoot, categoryDir, completeJobDir);

    expect(await fs.readFile(finalPath, "utf8")).toBe("complete-mkv-payload");
    await expect(fs.access(staged)).rejects.toThrow();
    expect(await fs.readdir(completeJobDir)).toEqual(["Show.S01E01.mkv"]);
    // First link failed with EXDEV across dirs; second link published hidden sibling atomically.
    expect(fsControl.linkCalls).toHaveLength(2);
    expect(fsControl.linkCalls[1][0]).toMatch(/\.Show\.S01E01\.mkv\.tmp-/);
    expect(fsControl.linkCalls[1][1]).toBe(finalPath);
    expect(fsControl.renameCalls).toHaveLength(0);

    // Non-overwrite guarantee: moving into an occupied target fails with EEXIST and keeps original.
    const staged2 = path.join(tempJobDir, "Show.S01E01.mkv");
    await fs.writeFile(staged2, "duplicate-payload");
    await expect(
      moveIntoJobDir(staged2, finalPath, tempJobDir, completeRoot, categoryDir, completeJobDir)
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(finalPath, "utf8")).toBe("complete-mkv-payload");
    expect(await fs.readdir(completeJobDir)).toEqual(["Show.S01E01.mkv"]);
  });

  it("falls back to hidden sibling copy + atomic rename when destination FS prohibits hard links (EPERM)", async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "pf-move-eperm-"));
    cleanupDirs.push(root);
    const completeRoot = path.join(root, "complete");
    const categoryDir = path.join(completeRoot, "sonarr");
    const completeJobDir = path.join(categoryDir, "Show.S01E02-job2");
    const tempJobDir = path.join(root, "incomplete", "Show.S01E02-job2");
    await fs.mkdir(tempJobDir, { recursive: true });
    await fs.mkdir(categoryDir, { recursive: true });

    const staged = path.join(tempJobDir, "Show.S01E02.mkv");
    const finalPath = path.join(completeJobDir, "Show.S01E02.mkv");
    await fs.writeFile(staged, "cifs-mkv-payload");

    fsControl.linkMode = "eperm-all";
    await moveIntoJobDir(staged, finalPath, tempJobDir, completeRoot, categoryDir, completeJobDir);

    expect(await fs.readFile(finalPath, "utf8")).toBe("cifs-mkv-payload");
    await expect(fs.access(staged)).rejects.toThrow();
    expect(await fs.readdir(completeJobDir)).toEqual(["Show.S01E02.mkv"]);
    expect(fsControl.renameCalls).toHaveLength(1);
    expect(fsControl.renameCalls[0][0]).toMatch(/\.Show\.S01E02\.mkv\.tmp-/);
    expect(fsControl.renameCalls[0][1]).toBe(finalPath);

    // Non-overwrite check still rejects with EEXIST when target already exists.
    const staged2 = path.join(tempJobDir, "Show.S01E02.mkv");
    await fs.writeFile(staged2, "overwrite-attempt");
    await expect(
      moveIntoJobDir(staged2, finalPath, tempJobDir, completeRoot, categoryDir, completeJobDir)
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(finalPath, "utf8")).toBe("cifs-mkv-payload");
    expect(await fs.readdir(completeJobDir)).toEqual(["Show.S01E02.mkv"]);
  });
});
