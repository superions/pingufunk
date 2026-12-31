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

const ACTIVE_TEMP_STATUSES = new Set(["queued", "paused", "downloading", "converting"]);

export interface DownloadRefRow {
  id: string;
  title: string;
  category: string;
  filePath: string | null;
  status?: string;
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

export async function buildOrphanReferenceIndex(
  completeRoot: string,
  tempRoot: string,
  mappedRoot: string | null,
  injectedRows?: DownloadRefRow[]
): Promise<ReferenceIndex> {
  const rows =
    injectedRows ??
    (await prisma.download.findMany({
      select: { id: true, title: true, category: true, filePath: true, status: true },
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

    // Only active/pending jobs own temp staging entries; failed/completed rows must not
    // permanently shield temp leftovers from orphan cleanup.
    const protectsTemp = !row.status || ACTIVE_TEMP_STATUSES.has(row.status);
    if (protectsTemp) {
      tempOwnedNames.add(row.id);
      if (jobDir) {
        tempOwnedNames.add(jobDir);
        dirs.add(path.resolve(tempRoot, jobDir));
      }
    }
    if (jobDir && pubCategory && !pubCategory.includes("..") && !pubCategory.includes("/")) {
      dirs.add(path.resolve(completeRoot, pubCategory, jobDir));
      if (protectsTemp) {
        dirs.add(path.resolve(tempRoot, pubCategory, jobDir));
      }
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

export function isProtectedOrphanPath(
  absPath: string,
  scope: OrphanScope,
  completeRoot: string,
  tempRoot: string,
  refs: ReferenceIndex
): boolean {
  if (refs.files.has(absPath)) return true;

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
    if (topEntry) {
      for (const owned of refs.tempOwnedNames) {
        if (
          topEntry === owned ||
          topEntry.startsWith(`${owned}.`) ||
          topEntry.startsWith(`${owned}-`)
        ) {
          return true;
        }
      }
    }
  }

  return false;
}
