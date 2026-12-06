import * as fs from "node:fs/promises";
import path from "node:path";
import { assertWritesEnabled } from "@/lib/write-gate";
import { assertLocalFileSafeForRemoval, UnsafeDownloadPathError } from "@/lib/download-paths";
import {
  buildOrphanReferenceIndex,
  isInsidePath,
  isProtectedOrphanPath,
  normalizeOrphanRelativePath,
  resolveOrphanRoots,
  toPosixRelative,
  type OrphanScanOptions,
  type OrphanScope,
  type ReferenceIndex,
} from "./orphan-paths";

export { normalizeOrphanRelativePath, type OrphanScope };

export const ORPHAN_MIN_AGE_MS = 10 * 60 * 1000;
const MAX_SCAN_RESULTS = 500;
const MAX_COMPLETE_DEPTH = 3;
const MAX_TEMP_DEPTH = 3;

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
      (fullPath === params.excludeRoot || isInsidePath(params.excludeRoot, fullPath))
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
      isProtectedOrphanPath(
        fullPath,
        params.scope,
        params.completeRoot,
        params.tempRoot,
        params.refs
      )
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
export async function scanOrphanFiles(options?: OrphanScanOptions): Promise<OrphanScanResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const minAgeMs = options?.minAgeMs ?? ORPHAN_MIN_AGE_MS;
  const { completeRoot, tempRoot, mappedRoot, categories } = await resolveOrphanRoots(options);
  const refs = await buildOrphanReferenceIndex(completeRoot, tempRoot, mappedRoot, options?.rows);

  const results: OrphanFileEntry[] = [];
  const state = { truncated: false };

  // 1. Scan known category directories beneath DOWNLOAD_FOLDER_PATH (excluding tempRoot).
  for (const category of categories) {
    if (state.truncated) break;
    const catDir = path.resolve(completeRoot, category);
    if (catDir === tempRoot || isInsidePath(tempRoot, catDir)) continue;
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
  options?: OrphanScanOptions
): Promise<OrphanDeleteResult> {
  assertWritesEnabled();
  const nowMs = options?.nowMs ?? Date.now();
  const minAgeMs = options?.minAgeMs ?? ORPHAN_MIN_AGE_MS;
  const { completeRoot, tempRoot, mappedRoot, categories } = await resolveOrphanRoots(options);
  const categorySet = new Set(categories);
  const refs = await buildOrphanReferenceIndex(completeRoot, tempRoot, mappedRoot, options?.rows);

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
      !isInsidePath(scopeRoot, absPath) ||
      (item.scope === "complete" && (absPath === tempRoot || isInsidePath(tempRoot, absPath)))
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
    if (isProtectedOrphanPath(absPath, item.scope, completeRoot, tempRoot, refs)) {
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
