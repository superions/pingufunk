import { afterEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { jobDirectoryName, safeReleaseName } from "@/lib/download-paths";
import {
  deleteOrphanFiles,
  normalizeOrphanRelativePath,
  ORPHAN_MIN_AGE_MS,
  scanOrphanFiles,
} from "./orphan-scanner";

let rootDir: string | undefined;

function setAgeMinutes(filePath: string, minutesAgo: number, nowMs: number): void {
  const target = new Date(nowMs - minutesAgo * 60_000);
  utimesSync(filePath, target, target);
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (rootDir) {
    rmSync(rootDir, { recursive: true, force: true });
    rootDir = undefined;
  }
});

describe("orphan-scanner", () => {
  it("validates relative paths fail-closed against traversal, NUL, and absolute prefixes", () => {
    expect(normalizeOrphanRelativePath("complete", "sonarr/job-1/file.mkv")).toBe(
      "sonarr/job-1/file.mkv"
    );
    expect(normalizeOrphanRelativePath("temp", "stale.part")).toBe("stale.part");
    expect(normalizeOrphanRelativePath("complete", "top-level.mkv")).toBeNull();
    expect(normalizeOrphanRelativePath("complete", "../etc/passwd")).toBeNull();
    expect(normalizeOrphanRelativePath("temp", "a/../b")).toBeNull();
    expect(normalizeOrphanRelativePath("temp", "/etc/passwd")).toBeNull();
    expect(normalizeOrphanRelativePath("temp", "bad\u0000name")).toBeNull();
    expect(normalizeOrphanRelativePath("temp", "bad\\name")).toBeNull();
  });

  it("scans complete and nested incomplete without duplicates, excluding fresh, referenced, mapped, and symlinked files", async () => {
    rootDir = mkdtempSync(path.join(tmpdir(), "pf-orphan-unit-"));
    const completeRoot = path.join(rootDir, "downloads");
    const tempRoot = path.join(completeRoot, "incomplete"); // nested inside completeRoot!
    const mappedRoot = "/remote/media/downloads";
    const nowMs = Date.now();

    const orphanCompleteDir = path.join(completeRoot, "sonarr", "orphan-job-dir");
    const orphanCompleteFile = path.join(orphanCompleteDir, "Orphan.S01E01.mkv");
    const freshCompleteDir = path.join(completeRoot, "sonarr", "fresh-job-dir");
    const freshCompleteFile = path.join(freshCompleteDir, "Fresh.S01E02.mkv");

    const refJobId = "11111111-1111-1111-1111-111111111111";
    const refTitle = "Referenced.S01E01.1080p.WEB.h264-MED";
    const refDir = path.join(completeRoot, "sonarr", jobDirectoryName(refTitle, refJobId));
    const refFile = path.join(refDir, `${safeReleaseName(refTitle)}.mkv`);

    const mappedJobId = "22222222-2222-2222-2222-222222222222";
    const mappedTitle = "Mapped.S01E02.1080p.WEB.h264-MED";
    const mappedDir = path.join(completeRoot, "radarr", "legacy-mapped-dir");
    const mappedLocalFile = path.join(mappedDir, "Mapped.2024.mkv");
    const mappedSidecarFile = path.join(mappedDir, "Mapped.2024.deu.srt");
    const mappedDbPath = path.join(mappedRoot, "radarr", "legacy-mapped-dir", "Mapped.2024.mkv");

    const orphanTempDir = path.join(tempRoot, "stale-temp-job");
    const orphanTempFile = path.join(orphanTempDir, "partial.ts");
    const activeTempDir = path.join(tempRoot, jobDirectoryName(refTitle, refJobId));
    const activeTempFile = path.join(activeTempDir, "segment.ts");

    const outsideSecret = path.join(rootDir, "outside.txt");
    writeFileSync(outsideSecret, "secret-outside");

    for (const dir of [
      orphanCompleteDir,
      freshCompleteDir,
      refDir,
      mappedDir,
      orphanTempDir,
      activeTempDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    writeFileSync(orphanCompleteFile, "orphan-complete-bytes");
    writeFileSync(freshCompleteFile, "fresh-bytes");
    writeFileSync(refFile, "referenced-bytes");
    writeFileSync(mappedLocalFile, "mapped-bytes");
    writeFileSync(mappedSidecarFile, "mapped-sidecar-bytes");
    writeFileSync(orphanTempFile, "orphan-temp-bytes");
    writeFileSync(activeTempFile, "active-temp-bytes");

    const symlinkFile = path.join(orphanCompleteDir, "sneaky-link.mkv");
    symlinkSync(outsideSecret, symlinkFile);

    // Mark old files as 25 minutes old, fresh file as 2 minutes old.
    for (const oldFile of [
      orphanCompleteFile,
      refFile,
      mappedLocalFile,
      mappedSidecarFile,
      orphanTempFile,
      activeTempFile,
    ]) {
      setAgeMinutes(oldFile, 25, nowMs);
    }
    setAgeMinutes(freshCompleteFile, 2, nowMs);

    const rows = [
      { id: refJobId, title: refTitle, category: "sonarr", filePath: refFile },
      { id: mappedJobId, title: mappedTitle, category: "radarr", filePath: mappedDbPath },
    ];

    const scan = await scanOrphanFiles({
      completePath: completeRoot,
      tempPath: tempRoot,
      mappedBasePath: mappedRoot,
      categories: ["sonarr", "radarr", "incomplete"], // even if "incomplete" appeared as category, it must not duplicate!
      rows,
      nowMs,
      minAgeMs: ORPHAN_MIN_AGE_MS,
    });

    expect(scan.truncated).toBe(false);
    expect(scan.items.map((item) => `${item.scope}:${item.relativePath}`)).toEqual([
      "complete:sonarr/orphan-job-dir/Orphan.S01E01.mkv",
      "temp:stale-temp-job/partial.ts",
    ]);
    // Never leak absolute host paths.
    expect(JSON.stringify(scan)).not.toContain(rootDir);

    // Delete orphans and re-verify protection of fresh, referenced, symlink, and traversal targets.
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    const del = await deleteOrphanFiles(
      [
        { scope: "complete", relativePath: "sonarr/orphan-job-dir/Orphan.S01E01.mkv" },
        { scope: "temp", relativePath: "stale-temp-job/partial.ts" },
        { scope: "complete", relativePath: "sonarr/fresh-job-dir/Fresh.S01E02.mkv" },
        { scope: "complete", relativePath: "sonarr/orphan-job-dir/sneaky-link.mkv" },
        { scope: "complete", relativePath: "radarr/legacy-mapped-dir/Mapped.2024.mkv" },
        { scope: "temp", relativePath: "../outside.txt" },
      ],
      {
        completePath: completeRoot,
        tempPath: tempRoot,
        mappedBasePath: mappedRoot,
        categories: ["sonarr", "radarr"],
        rows,
        nowMs,
        minAgeMs: ORPHAN_MIN_AGE_MS,
      }
    );

    expect(del.deleted).toBe(2);
    expect(del.skipped).toBe(4);
    expect(del.freedBytes).toBe(
      Buffer.byteLength("orphan-complete-bytes") + Buffer.byteLength("orphan-temp-bytes")
    );
    expect(existsSync(orphanCompleteFile)).toBe(false);
    expect(existsSync(orphanTempFile)).toBe(false);
    // Empty temp job directory is cleaned up; complete dir still holds the untouched symlink.
    expect(existsSync(orphanTempDir)).toBe(false);
    expect(lstatSync(symlinkFile).isSymbolicLink()).toBe(true);
    expect(existsSync(outsideSecret)).toBe(true);
    expect(existsSync(freshCompleteFile)).toBe(true);
    expect(existsSync(mappedLocalFile)).toBe(true);
  });

  it("caps scan results at 500 entries and sets truncated=true", async () => {
    rootDir = mkdtempSync(path.join(tmpdir(), "pf-orphan-cap-"));
    const completeRoot = path.join(rootDir, "downloads");
    const tempRoot = path.join(completeRoot, "incomplete");
    const bulkDir = path.join(tempRoot, "many");
    mkdirSync(bulkDir, { recursive: true });
    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 30 * 60_000);

    for (let i = 0; i < 505; i++) {
      const f = path.join(bulkDir, `f-${String(i).padStart(4, "0")}.tmp`);
      writeFileSync(f, "x");
      utimesSync(f, oldTime, oldTime);
    }

    const scan = await scanOrphanFiles({
      completePath: completeRoot,
      tempPath: tempRoot,
      categories: ["sonarr"],
      rows: [],
      nowMs,
    });

    expect(scan.items).toHaveLength(500);
    expect(scan.truncated).toBe(true);
  });

  it("detects temp leftovers of failed and completed jobs as orphans while still protecting active jobs and completed outputs", async () => {
    rootDir = mkdtempSync(path.join(tmpdir(), "pf-orphan-status-"));
    const completeRoot = path.join(rootDir, "downloads");
    const tempRoot = path.join(completeRoot, "incomplete");
    const nowMs = Date.now();

    const failedId = "33333333-3333-3333-3333-333333333333";
    const failedTitle = "Failed.S01E01.1080p.WEB.h264-MED";
    const completedId = "44444444-4444-4444-4444-444444444444";
    const completedTitle = "Done.S01E02.1080p.WEB.h264-MED";
    const activeId = "55555555-5555-5555-5555-555555555555";
    const activeTitle = "Active.S01E03.1080p.WEB.h264-MED";

    const failedTempFile = path.join(tempRoot, jobDirectoryName(failedTitle, failedId), "part.mp4");
    const completedTempFile = path.join(
      tempRoot,
      jobDirectoryName(completedTitle, completedId),
      "leftover.ts"
    );
    const completedFinalFile = path.join(
      completeRoot,
      "sonarr",
      jobDirectoryName(completedTitle, completedId),
      `${safeReleaseName(completedTitle)}.mkv`
    );
    const activeTempFile = path.join(tempRoot, jobDirectoryName(activeTitle, activeId), "live.mp4");

    for (const file of [failedTempFile, completedTempFile, completedFinalFile, activeTempFile]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "payload");
      setAgeMinutes(file, 30, nowMs);
    }

    const scan = await scanOrphanFiles({
      completePath: completeRoot,
      tempPath: tempRoot,
      categories: ["sonarr"],
      nowMs,
      rows: [
        {
          id: failedId,
          title: failedTitle,
          category: "sonarr",
          filePath: null,
          status: "failed",
        },
        {
          id: completedId,
          title: completedTitle,
          category: "sonarr",
          filePath: completedFinalFile,
          status: "completed",
        },
        {
          id: activeId,
          title: activeTitle,
          category: "sonarr",
          filePath: null,
          status: "downloading",
        },
      ],
    });

    expect(scan.items.map((item) => `${item.scope}:${item.relativePath}`).sort()).toEqual(
      [
        `temp:${jobDirectoryName(failedTitle, failedId)}/part.mp4`,
        `temp:${jobDirectoryName(completedTitle, completedId)}/leftover.ts`,
      ].sort()
    );
  });
});
