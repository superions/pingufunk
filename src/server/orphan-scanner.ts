import * as fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "@/lib/db";
import { assertWritesEnabled } from "@/lib/write-gate";
import {
  assertLocalFileSafeForRemoval,
  getDownloadBasePath,
  jobDirectoryName,
  publicDownloadCategory,
  UnsafeDownloadPathError,
} from "@/lib/download-paths";
import { getAvailableCategories } from "@/downloads/categories";

export const ORPHAN_MIN_AGE_MS = 10 * 60 * 1000;
const MAX_SCAN_RESULTS = 500;
const MAX_COMPLETE_DEPTH = 3;
const MAX_TEMP_DEPTH = 3;

export type OrphanScope = "complete" | "temp";

export interface OrphanFileEntry {
  scope: OrphanScope;
  relativePath: string;
  sizeBytes: number;
  modifiedAt: string;
}

export interface OrphanScanResult {
  items: OrphanFileEntry[];
  totalBytes: number;
  truncated: boolean;
  scannedAt: string;
}

export interface OrphanDeleteRequestItem {
  scope: OrphanScope;
  relativePath: string;
}

export interface OrphanDeleteResult {
  deleted: number;
  skipped: number;
  freedBytes: number;
  errors: Array<{ scope: OrphanScope; relativePath: string; reason: string }>;
}

interface DownloadRefRow {
  id: string;
  title: string;
  category: string;
  filePath: string | null;
}

interface ScanOptions {
  completePath?: string;
  tempPath?: string;
  mappedBasePath?: string;
  categories?: string[];
  rows?: DownloadRefRow[];
  nowMs?: number;
  minAgeMs?: number;
}

interface ReferenceIndex {
  files: Set<string>;
  dirs: Set<string>;
  tempOwnedNames: Set<string>;
}

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function toPosixRelative(root: string, target: string): string {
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

async function resolveRoots(options?: ScanOptions): Promise<{
  completeRoot: string;
  tempRoot: string;
  mappedRoot: string | null;
  categories: string[];
}> {
  const completeRoot = path.resolve(options?.completePath ?? (await getDownloadBasePath()));
  const tempRoot = path.resolve(
    options?.tempPath ?? (process.env.DOWNLOAD_TEMP_PATH || path.join(completeRoot, "incomplete"))
  );
  const rawMapped =
    options?.mappedBasePath !== undefined
      ? options.mappedBasePath
      : process.env.DOWNLOAD_FOLDER_PATH_MAPPING;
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

async function buildReferenceIndex(
  completeRoot: string,
  tempRoot: string,
  mappedRoot: string | null,
  injectedRows?: DownloadRefRow[]
): Promise<ReferenceIndex> {
  const rows =
    injectedRows ??
    (await prisma.download.findMany({
      select: { id: true, title: true, category: true, filePath: true },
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

    tempOwnedNames.add(row.id);
    if (jobDir) {
      tempOwnedNames.add(jobDir);
      dirs.add(path.resolve(tempRoot, jobDir));
      if (pubCategory && !pubCategory.includes("..") && !pubCategory.includes("/")) {
        dirs.add(path.resolve(completeRoot, pubCategory, jobDir));
        dirs.add(path.resolve(tempRoot, pubCategory, jobDir));
      }
    }

    if (row.filePath) {
      const stored = path.resolve(row.filePath);
      files.add(stored);

      let localResolved: string | null = null;
      if (isInside(completeRoot, stored)) {
        localResolved = stored;
      } else if (mappedRoot && isInside(mappedRoot, stored)) {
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

function isProtectedPath(
  absPath: string,
  scope: OrphanScope,
  completeRoot: string,
  tempRoot: string,
  refs: ReferenceIndex
): boolean {
  if (refs.files.has(absPath)) return true;

  const scopeRoot = scope === "complete" ? completeRoot : tempRoot;
  let current = path.dirname(absPath);
  while (current !== scopeRoot && isInside(scopeRoot, current)) {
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

async function walkScope(params: {
  dir: string;
  depth: number;
  maxDepth: number;
  scope: OrphanScope;
  scopeRoot: string;
  completeRoot: string;
  tempRoot: string;
  excludeRoot: string | null;
  refs: ReferenceIndex;
  nowMs: number;
  minAgeMs: number;
  results: OrphanFileEntry[];
  state: { truncated: boolean };
}): Promise<void> {
  if (params.state.truncated) return;

  let entries;
  try {
    entries = await fs.readdir(params.dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return;
    throw error;
  }

  for (const entry of entries) {
    if (params.state.truncated) return;
    // Never follow or report symlinks.
    if (entry.isSymbolicLink()) continue;

    const fullPath = path.resolve(params.dir, entry.name);
    if (
      params.excludeRoot &&
      (fullPath === params.excludeRoot || isInside(params.excludeRoot, fullPath))
    ) {
      continue;
    }

    if (entry.isDirectory()) {
      if (params.depth < params.maxDepth) {
        await walkScope({
          ...params,
          dir: fullPath,
          depth: params.depth + 1,
        });
      }
      continue;
    }

    if (!entry.isFile()) continue;

    let stat;
    try {
      stat = await fs.lstat(fullPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;

    // Exclude files younger than minAgeMs to protect active transfers and Arr imports.
    if (params.nowMs - stat.mtimeMs < params.minAgeMs) continue;

    if (
      isProtectedPath(fullPath, params.scope, params.completeRoot, params.tempRoot, params.refs)
    ) {
      continue;
    }

    if (params.results.length >= MAX_SCAN_RESULTS) {
      params.state.truncated = true;
      return;
    }

    params.results.push({
      scope: params.scope,
      relativePath: toPosixRelative(params.scopeRoot, fullPath),
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
    });
  }
}

/**
 * Read-only scan for orphaned files in the download complete & temp directories.
 * Never returns absolute host paths, never follows symlinks, never mutates files or DB.
 */
export async function scanOrphanFiles(options?: ScanOptions): Promise<OrphanScanResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const minAgeMs = options?.minAgeMs ?? ORPHAN_MIN_AGE_MS;
  const { completeRoot, tempRoot, mappedRoot, categories } = await resolveRoots(options);
  const refs = await buildReferenceIndex(completeRoot, tempRoot, mappedRoot, options?.rows);

  const results: OrphanFileEntry[] = [];
  const state = { truncated: false };

  // 1. Scan known category directories beneath DOWNLOAD_FOLDER_PATH (excluding tempRoot).
  for (const category of categories) {
    if (state.truncated) break;
    const catDir = path.resolve(completeRoot, category);
    if (catDir === tempRoot || isInside(tempRoot, catDir)) continue;
    let stat;
    try {
      stat = await fs.lstat(catDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;

    await walkScope({
      dir: catDir,
      depth: 1,
      maxDepth: MAX_COMPLETE_DEPTH,
      scope: "complete",
      scopeRoot: completeRoot,
      completeRoot,
      tempRoot,
      excludeRoot: tempRoot,
      refs,
      nowMs,
      minAgeMs,
      results,
      state,
    });
  }

  // 2. Scan DOWNLOAD_TEMP_PATH once without duplicating nested `<base>/incomplete`.
  if (!state.truncated) {
    let tempStat = null;
    try {
      tempStat = await fs.lstat(tempRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (tempStat && tempStat.isDirectory() && !tempStat.isSymbolicLink()) {
      await walkScope({
        dir: tempRoot,
        depth: 1,
        maxDepth: MAX_TEMP_DEPTH,
        scope: "temp",
        scopeRoot: tempRoot,
        completeRoot,
        tempRoot,
        excludeRoot: null,
        refs,
        nowMs,
        minAgeMs,
        results,
        state,
      });
    }
  }

  results.sort((a, b) =>
    a.scope === b.scope
      ? a.relativePath.localeCompare(b.relativePath)
      : a.scope.localeCompare(b.scope)
  );
  const totalBytes = results.reduce((sum, entry) => sum + entry.sizeBytes, 0);

  return {
    items: results,
    totalBytes,
    truncated: state.truncated,
    scannedAt: new Date(nowMs).toISOString(),
  };
}

async function removeEmptyJobDirAfterOrphanDelete(
  absFilePath: string,
  scope: OrphanScope,
  scopeRoot: string
): Promise<void> {
  const dir = path.dirname(absFilePath);
  const relative = path.relative(scopeRoot, dir);
  const segments = relative.split(path.sep).filter(Boolean);
  // Complete requires `<category>/<jobDir>` (depth >= 2); temp requires `<jobDir>` (depth >= 1).
  const minDepth = scope === "complete" ? 2 : 1;
  if (relative.startsWith("..") || path.isAbsolute(relative) || segments.length < minDepth) return;
  await fs.rmdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(error.code ?? "")) {
      throw error;
    }
  });
}

/**
 * Re-verify every requested orphan path immediately before deletion against DB references,
 * minimum age (>= 10 min), and symlink/root-escape guards, then unlink individually.
 */
export async function deleteOrphanFiles(
  items: OrphanDeleteRequestItem[],
  options?: ScanOptions
): Promise<OrphanDeleteResult> {
  assertWritesEnabled();
  const nowMs = options?.nowMs ?? Date.now();
  const minAgeMs = options?.minAgeMs ?? ORPHAN_MIN_AGE_MS;
  const { completeRoot, tempRoot, mappedRoot, categories } = await resolveRoots(options);
  const categorySet = new Set(categories);
  const refs = await buildReferenceIndex(completeRoot, tempRoot, mappedRoot, options?.rows);

  const seen = new Set<string>();
  let deleted = 0;
  let skipped = 0;
  let freedBytes = 0;
  const errors: OrphanDeleteResult["errors"] = [];
  const skip = (scope: OrphanScope, relativePath: string, reason?: string) => {
    skipped++;
    if (reason) errors.push({ scope, relativePath, reason });
  };

  for (const item of items) {
    const normalized = normalizeOrphanRelativePath(item.scope, item.relativePath);
    if (!normalized) {
      skip(item.scope, item.relativePath, "Ungültiger relativer Pfad");
      continue;
    }
    const dedupeKey = `${item.scope}:${normalized}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    if (item.scope === "complete" && !categorySet.has(normalized.split("/")[0])) {
      skip(item.scope, normalized, "Unbekannte Download-Kategorie");
      continue;
    }

    const scopeRoot = item.scope === "complete" ? completeRoot : tempRoot;
    const absPath = path.resolve(scopeRoot, normalized);
    if (
      !isInside(scopeRoot, absPath) ||
      (item.scope === "complete" && (absPath === tempRoot || isInside(tempRoot, absPath)))
    ) {
      skip(item.scope, normalized, "Pfad liegt außerhalb des zulässigen Bereichs");
      continue;
    }

    let safe = false;
    try {
      safe = await assertLocalFileSafeForRemoval(absPath, scopeRoot);
    } catch (error) {
      if (error instanceof UnsafeDownloadPathError) {
        skip(item.scope, normalized, "Pfad ist kein sicherer regulärer Dateieintrag");
        continue;
      }
      throw error;
    }
    if (!safe) {
      skip(item.scope, normalized);
      continue;
    }

    let stat;
    try {
      stat = await fs.lstat(absPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        skip(item.scope, normalized);
        continue;
      }
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      skip(item.scope, normalized, "Symlinks und Verzeichnisse werden nicht gelöscht");
      continue;
    }
    if (nowMs - stat.mtimeMs < minAgeMs) {
      skip(item.scope, normalized, "Datei ist jünger als 10 Minuten");
      continue;
    }
    if (isProtectedPath(absPath, item.scope, completeRoot, tempRoot, refs)) {
      skip(item.scope, normalized, "Datei wird von einem Datenbank-Download referenziert");
      continue;
    }

    try {
      await fs.unlink(absPath);
      deleted++;
      freedBytes += stat.size;
      await removeEmptyJobDirAfterOrphanDelete(absPath, item.scope, scopeRoot).catch(() => {});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") skip(item.scope, normalized);
      else throw error;
    }
  }

  return { deleted, skipped, freedBytes, errors };
}
