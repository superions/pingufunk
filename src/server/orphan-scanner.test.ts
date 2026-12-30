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
    // Deterministic alphabetical ordering before the 500-entry cap
    expect(scan.items[0].relativePath).toBe("many/f-0000.tmp");
    expect(scan.items[499].relativePath).toBe("many/f-0499.tmp");
  });

  it("reports failed/completed temp orphans without fresh .resume.json, protects fresh .resume.json, and detects empty job dirs + removed custom categories (R4.1)", async () => {
    rootDir = mkdtempSync(path.join(tmpdir(), "pf-orphan-r41-"));
    const completeRoot = path.join(rootDir, "downloads");
    const tempRoot = path.join(completeRoot, "incomplete");
    const nowMs = Date.now();

    // 1. Failed job WITHOUT .resume.json -> temp files MUST be reported as orphans.
    const failedNoResumeId = "33333333-3333-4333-8333-333333333333";
    const failedNoResumeTitle = "Failed.NoResume.S01E01";
    const failedNoResumeDir = path.join(
      tempRoot,
      jobDirectoryName(failedNoResumeTitle, failedNoResumeId)
    );
    const failedNoResumeFile = path.join(failedNoResumeDir, "partial.mp4");

    // 2. Failed job WITH fresh valid .resume.json (2h old <= 24h) -> MUST remain protected!
    const failedFreshResumeId = "44444444-4444-4444-8444-444444444444";
    const failedFreshResumeTitle = "Failed.FreshResume.S01E02";
    const failedFreshResumeDir = path.join(
      tempRoot,
      jobDirectoryName(failedFreshResumeTitle, failedFreshResumeId)
    );
    const failedFreshResumePart = path.join(failedFreshResumeDir, "partial.mp4");
    const failedFreshResumeSidecar = path.join(failedFreshResumeDir, "partial.mp4.resume.json");

    // 3. Failed job WITH expired .resume.json (30h old > 24h) -> MUST be reported as orphans!
    const failedExpiredResumeId = "55555555-5555-4555-8555-555555555555";
    const failedExpiredResumeTitle = "Failed.ExpiredResume.S01E03";
    const failedExpiredResumeDir = path.join(
      tempRoot,
      jobDirectoryName(failedExpiredResumeTitle, failedExpiredResumeId)
    );
    const failedExpiredResumeSidecar = path.join(failedExpiredResumeDir, "partial.mp4.resume.json");

    // 4. Completed job leftover temp file -> MUST be reported as orphan!
    const completedId = "66666666-6666-4666-8666-666666666666";
    const completedTitle = "Completed.Job.S01E04";
    const completedTempDir = path.join(tempRoot, jobDirectoryName(completedTitle, completedId));
    const completedTempFile = path.join(completedTempDir, "stale.tmp");

    // 5. Empty job dir under configured category (left after Arr import) + removed custom category folder.
    const emptyImportedDir = path.join(completeRoot, "sonarr", "imported-empty-job");
    const removedCustomJobDir = path.join(completeRoot, "removed_custom_cat", "old-job");
    const removedCustomFile = path.join(removedCustomJobDir, "Old.Custom.mkv");

    for (const dir of [
      failedNoResumeDir,
      failedFreshResumeDir,
      failedExpiredResumeDir,
      completedTempDir,
      emptyImportedDir,
      removedCustomJobDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }

    writeFileSync(failedNoResumeFile, "failed-no-resume");
    writeFileSync(failedFreshResumePart, "resumable-bytes");
    writeFileSync(failedFreshResumeSidecar, JSON.stringify({ etag: '"v1"', totalLength: 1000 }));
    writeFileSync(failedExpiredResumeSidecar, JSON.stringify({ etag: '"old"', totalLength: 1000 }));
    writeFileSync(completedTempFile, "leftover-temp");
    writeFileSync(removedCustomFile, "removed-category-file");

    setAgeMinutes(failedNoResumeFile, 30, nowMs);
    setAgeMinutes(failedFreshResumePart, 120, nowMs);
    setAgeMinutes(failedFreshResumeSidecar, 120, nowMs); // 2h <= 24h
    setAgeMinutes(failedExpiredResumeSidecar, 30 * 60, nowMs); // 30h > 24h
    setAgeMinutes(completedTempFile, 30, nowMs);
    setAgeMinutes(emptyImportedDir, 30, nowMs);
    setAgeMinutes(removedCustomFile, 30, nowMs);

    const rows = [
      {
        id: failedNoResumeId,
        title: failedNoResumeTitle,
        category: "sonarr",
        status: "failed",
        filePath: null,
      },
      {
        id: failedFreshResumeId,
        title: failedFreshResumeTitle,
        category: "sonarr",
        status: "failed",
        filePath: null,
      },
      {
        id: failedExpiredResumeId,
        title: failedExpiredResumeTitle,
        category: "sonarr",
        status: "failed",
        filePath: null,
      },
      {
        id: completedId,
        title: completedTitle,
        category: "sonarr",
        status: "completed",
        filePath: path.join(completeRoot, "sonarr", "done", "Completed.Job.mkv"),
      },
    ];

    const scan = await scanOrphanFiles({
      completePath: completeRoot,
      tempPath: tempRoot,
      categories: ["sonarr"], // removed_custom_cat is NOT in configured categories!
      rows,
      nowMs,
      minAgeMs: ORPHAN_MIN_AGE_MS,
    });

    const reportedPaths = scan.items.map(
      (item) => `${item.scope}:${item.relativePath}:${item.kind}`
    );
    expect(reportedPaths).toEqual([
      "complete:removed_custom_cat/old-job/Old.Custom.mkv:file",
      "complete:sonarr/imported-empty-job:directory",
      `temp:${jobDirectoryName(completedTitle, completedId)}/stale.tmp:file`,
      `temp:${jobDirectoryName(failedExpiredResumeTitle, failedExpiredResumeId)}/partial.mp4.resume.json:file`,
      `temp:${jobDirectoryName(failedNoResumeTitle, failedNoResumeId)}/partial.mp4:file`,
    ]);
    // Fresh resumable failed job is strictly excluded from orphan results.
    expect(reportedPaths.some((p) => p.includes("FreshResume"))).toBe(false);

    // Delete all reported entries -> removes empty job dir AND prunes removed_custom_cat parent,
    // while keeping configured `sonarr` category folder and fresh resumable staging files intact.
    vi.stubEnv("PINGUFUNK_WRITES_ENABLED", "1");
    const del = await deleteOrphanFiles(
      scan.items.map(({ scope, relativePath }) => ({ scope, relativePath })),
      {
        completePath: completeRoot,
        tempPath: tempRoot,
        categories: ["sonarr"],
        rows,
        nowMs,
        minAgeMs: ORPHAN_MIN_AGE_MS,
      }
    );
    expect(del.deleted).toBe(5);
    expect(del.skipped).toBe(0);
    expect(existsSync(emptyImportedDir)).toBe(false);
    expect(existsSync(path.join(completeRoot, "sonarr"))).toBe(true); // configured category preserved
    expect(existsSync(path.join(completeRoot, "removed_custom_cat"))).toBe(false); // removed category pruned
    expect(existsSync(failedFreshResumePart)).toBe(true);
    expect(existsSync(failedFreshResumeSidecar)).toBe(true);
  });
});
