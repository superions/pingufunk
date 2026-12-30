import * as fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/db";
import { getDownloadPathMapping, getDownloadTempPath } from "@/lib/env";
import {
  getAvailableCategories,
  getDownloadBasePath,
  jobDirectoryName,
  publicDownloadCategory,
} from "@/lib/download-paths";

export type OrphanScope = "complete" | "temp";

export interface DownloadRefRow {
  id: string;
  title: string;
  category: string;
  status?: string;
  filePath: string | null;
}

export interface OrphanScanOptions {
  completePath?: string;
  tempPath?: string;
  mappedBasePath?: string;
  categories?: string[];
  rows?: DownloadRefRow[];
  nowMs?: number;
  minAgeMs?: number;
}

export interface ReferenceIndex {
  files: Set<string>;
  dirs: Set<string>;
  tempOwnedNames: Set<string>;
}

const ACTIVE_TEMP_STATUSES = new Set([
  "queued",
  "paused",
  "downloading",
  "converting",
  "processing",
]);
/** Protect failed jobs' temp staging directories only while a valid `.resume.json` sidecar is <= 24 h old. */
const RESUME_SIDECAR_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_RESUME_SIDECAR_BYTES = 16 * 1024;

export function isInsidePath(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function toPosixRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join("/");
}

/** Validate a relative path from API input without traversal, NUL, or absolute prefix. */
export function normalizeOrphanRelativePath(scope: OrphanScope, rawPath: string): string | null {
  if (
    !rawPath ||
    rawPath.length > 512 ||
    rawPath.startsWith("/") ||
    rawPath.endsWith("/") ||
    rawPath.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(rawPath)
  ) {
    return null;
  }
  const segments = rawPath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  if (scope === "complete" && segments.length < 2) {
    return null;
  }
  return segments.join("/");
}

export async function resolveOrphanRoots(options?: OrphanScanOptions): Promise<{
  completeRoot: string;
  tempRoot: string;
  mappedRoot: string | null;
  categories: string[];
}> {
  const completeRoot = path.resolve(options?.completePath ?? (await getDownloadBasePath()));
  const tempRoot = path.resolve(options?.tempPath ?? getDownloadTempPath(completeRoot));
  const rawMapped =
    options?.mappedBasePath !== undefined ? options.mappedBasePath : getDownloadPathMapping();
  const mappedRoot = rawMapped ? path.resolve(rawMapped) : null;

  const baseCategories = options?.categories ?? (await getAvailableCategories());
  const categorySet = new Set<string>(["default", ...baseCategories]);
  return {
    completeRoot,
    tempRoot,
    mappedRoot,
    categories: [...categorySet],
  };
}

async function hasFreshValidResumeSidecar(tempJobDir: string, nowMs: number): Promise<boolean> {
  let entries;
  try {
    entries = await fs.readdir(tempJobDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".resume.json")) {
      continue;
    }
    const candidate = path.join(tempJobDir, entry.name);
    let stat;
    try {
      stat = await fs.lstat(candidate);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    if (stat.size <= 0 || stat.size > MAX_RESUME_SIDECAR_BYTES) continue;
    if (nowMs - stat.mtimeMs > RESUME_SIDECAR_MAX_AGE_MS) continue;
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(candidate, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

export async function buildOrphanReferenceIndex(
  completeRoot: string,
  tempRoot: string,
  mappedRoot: string | null,
  injectedRows?: DownloadRefRow[],
  nowMs: number = Date.now()
): Promise<ReferenceIndex> {
  const rows =
    injectedRows ??
    (await prisma.download.findMany({
      select: { id: true, title: true, category: true, status: true, filePath: true },
    }));

  const files = new Set<string>();
  const dirs = new Set<string>();
  const tempOwnedNames = new Set<string>();

  for (const row of rows) {
    let pubCategory = row.category;
    try {
      pubCategory = publicDownloadCategory(row.category);
    } catch {
      // Preserve raw category fallback for legacy rows.
    }

    let jobDir: string | null = null;
    try {
      jobDir = jobDirectoryName(row.title, row.id);
    } catch {
      jobDir = null;
    }

    // Protect temp staging directories strictly for active/paused jobs, OR for failed jobs
    // retaining a valid non-expired `.resume.json` sidecar (<= 24 h, coordinated with R4.3).
    // Completed jobs and non-resumable failed jobs are intentionally NOT protected in tempRoot.
    const status = row.status ?? "queued";
    let protectTemp = ACTIVE_TEMP_STATUSES.has(status);
    if (!protectTemp && status === "failed" && jobDir) {
      protectTemp = await hasFreshValidResumeSidecar(path.resolve(tempRoot, jobDir), nowMs);
    }

    if (protectTemp) {
      tempOwnedNames.add(row.id);
      if (jobDir) {
        tempOwnedNames.add(jobDir);
        dirs.add(path.resolve(tempRoot, jobDir));
        if (pubCategory && !pubCategory.includes("..") && !pubCategory.includes("/")) {
          dirs.add(path.resolve(tempRoot, pubCategory, jobDir));
        }
      }
    }

    // Protect destination complete job directory for active/completed jobs (and any row with a real filePath).
    if (
      jobDir &&
      (ACTIVE_TEMP_STATUSES.has(status) || status === "completed") &&
      pubCategory &&
      !pubCategory.includes("..") &&
      !pubCategory.includes("/")
    ) {
      dirs.add(path.resolve(completeRoot, pubCategory, jobDir));
    }

    if (row.filePath) {
      const stored = path.resolve(row.filePath);
      files.add(stored);

      let localResolved: string | null = null;
      if (isInsidePath(completeRoot, stored)) {
        localResolved = stored;
      } else if (mappedRoot && isInsidePath(mappedRoot, stored)) {
        localResolved = path.resolve(completeRoot, path.relative(mappedRoot, stored));
        files.add(localResolved);
      }

      if (localResolved) {
        const parentDir = path.dirname(localResolved);
        const relParent = path.relative(completeRoot, parentDir);
        const parentSegments = relParent.split(path.sep).filter(Boolean);
        // Protect sibling sidecars inside a job-owned directory (depth >= <category>/<jobDir>).
        if (
          !relParent.startsWith("..") &&
          !path.isAbsolute(relParent) &&
          parentSegments.length >= 2
        ) {
          dirs.add(parentDir);
        }
      }
    }
  }

  return { files, dirs, tempOwnedNames };
}

/** O(1) lookup against `tempOwnedNames` using delimiter prefixes instead of O(rows) linear scans. */
function matchesTempOwnedName(topEntry: string, tempOwnedNames: Set<string>): boolean {
  if (tempOwnedNames.has(topEntry)) return true;
  for (let i = 1; i < topEntry.length; i++) {
    const ch = topEntry[i];
    if (ch === "." || ch === "-") {
      if (tempOwnedNames.has(topEntry.slice(0, i))) return true;
    }
  }
  return false;
}

export function isProtectedOrphanPath(
  absPath: string,
  scope: OrphanScope,
  completeRoot: string,
  tempRoot: string,
  refs: ReferenceIndex
): boolean {
  if (refs.files.has(absPath) || refs.dirs.has(absPath)) return true;

  const scopeRoot = scope === "complete" ? completeRoot : tempRoot;
  let current = path.dirname(absPath);
  while (current !== scopeRoot && isInsidePath(scopeRoot, current)) {
    if (refs.dirs.has(current)) return true;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (scope === "temp") {
    const rel = path.relative(tempRoot, absPath);
    const topEntry = rel.split(path.sep)[0];
    if (topEntry && matchesTempOwnedName(topEntry, refs.tempOwnedNames)) {
      return true;
    }
  }

  return false;
}
