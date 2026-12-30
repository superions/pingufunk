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

export { normalizeOrphanRelativePath };

export const ORPHAN_MIN_AGE_MS = 10 * 60 * 1000;
const MAX_SCAN_RESULTS = 500;
const MAX_COMPLETE_DEPTH = 3;
const MAX_TEMP_DEPTH = 3;

interface OrphanFileEntry {
  scope: OrphanScope;
  relativePath: string;
  sizeBytes: number;
  modifiedAt: string;
  kind?: "file" | "directory";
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

async function discoverCompleteCategoryDirs(
  completeRoot: string,
  tempRoot: string,
  configuredCategories: readonly string[]
): Promise<string[]> {
  const dirNames = new Set<string>(configuredCategories);
  try {
    const entries = await fs.readdir(completeRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith(".")) continue;
      const fullPath = path.resolve(completeRoot, entry.name);
      if (fullPath === tempRoot || isInsidePath(tempRoot, fullPath)) continue;
      dirNames.add(entry.name);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "EACCES" && code !== "ENOTDIR") throw error;
  }
  return [...dirNames].sort((a, b) => a.localeCompare(b));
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

  // Deterministic alphabetical traversal BEFORE applying the MAX_SCAN_RESULTS cap.
  entries.sort((a, b) => a.name.localeCompare(b.name));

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
      let childNames: string[] = [];
      try {
        childNames = await fs.readdir(fullPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") continue;
        throw error;
      }

      if (childNames.length === 0) {
        // Report empty job directories under `<completeRoot>/<category>/<jobDir>` (depth >= 2)
        // or empty leftover temp job directories (`depth >= 1`) once past minAgeMs.
        const minEmptyDirDepth = params.scope === "complete" ? 1 : 1;
        if (params.depth >= minEmptyDirDepth) {
          let dirStat;
          try {
            dirStat = await fs.lstat(fullPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
          }
          if (
            dirStat.isDirectory() &&
            !dirStat.isSymbolicLink() &&
            params.nowMs - dirStat.mtimeMs >= params.minAgeMs &&
            !isProtectedOrphanPath(
              fullPath,
              params.scope,
              params.completeRoot,
              params.tempRoot,
              params.refs
            )
          ) {
            if (params.results.length >= MAX_SCAN_RESULTS) {
              params.state.truncated = true;
              return;
            }
            params.results.push({
              scope: params.scope,
              relativePath: toPosixRelative(params.scopeRoot, fullPath),
              sizeBytes: 0,
              modifiedAt: dirStat.mtime.toISOString(),
              kind: "directory",
            });
          }
        }
        continue;
      }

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
      kind: "file",
    });
  }
}

/**
 * Read-only scan for orphaned files and empty job directories in the download complete & temp
 * directories (including removed custom category folders). Never returns absolute host paths,
 * never follows symlinks, never mutates files or DB.
 */
export async function scanOrphanFiles(options?: OrphanScanOptions): Promise<OrphanScanResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const minAgeMs = options?.minAgeMs ?? ORPHAN_MIN_AGE_MS;
  const { completeRoot, tempRoot, mappedRoot, categories } = await resolveOrphanRoots(options);
  const refs = await buildOrphanReferenceIndex(
    completeRoot,
    tempRoot,
    mappedRoot,
    options?.rows,
    nowMs
  );

  const results: OrphanFileEntry[] = [];
  const state = { truncated: false };

  // 1. Scan ALL non-hidden subdirectories beneath DOWNLOAD_FOLDER_PATH (configured + removed custom categories).
  const discoveredCategories = await discoverCompleteCategoryDirs(
    completeRoot,
    tempRoot,
    categories
  );
  for (const category of discoveredCategories) {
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

async function removeEmptyParentDirsAfterOrphanDelete(
  absPath: string,
  scope: OrphanScope,
  scopeRoot: string,
  configuredCategories: Set<string>
): Promise<void> {
  let dir = path.dirname(absPath);
  while (dir !== scopeRoot && isInsidePath(scopeRoot, dir)) {
    const relative = path.relative(scopeRoot, dir);
    const segments = relative.split(path.sep).filter(Boolean);
    if (relative.startsWith("..") || path.isAbsolute(relative) || segments.length === 0) break;
    // Never remove configured top-level category folders under completeRoot;
    // removed custom category folders (segments.length === 1 && !configured) may be pruned when empty.
    if (scope === "complete" && segments.length === 1 && configuredCategories.has(segments[0])) {
      break;
    }
    try {
      await fs.rmdir(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(code)) break;
      throw error;
    }
    dir = path.dirname(dir);
  }
}

/**
 * Re-verify every requested orphan path immediately before deletion against DB references,
 * minimum age (>= 10 min), and symlink/root-escape guards, then unlink files or rmdir empty job dirs.
 */
export async function deleteOrphanFiles(
  items: OrphanDeleteRequestItem[],
  options?: OrphanScanOptions
): Promise<OrphanDeleteResult> {
  assertWritesEnabled();
  const nowMs = options?.nowMs ?? Date.now();
  const minAgeMs = options?.minAgeMs ?? ORPHAN_MIN_AGE_MS;
  const { completeRoot, tempRoot, mappedRoot, categories } = await resolveOrphanRoots(options);
  const configuredCategories = new Set(categories);
  const refs = await buildOrphanReferenceIndex(
    completeRoot,
    tempRoot,
    mappedRoot,
    options?.rows,
    nowMs
  );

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

    const scopeRoot = item.scope === "complete" ? completeRoot : tempRoot;
    const absPath = path.resolve(scopeRoot, normalized);
    if (
      !isInsidePath(scopeRoot, absPath) ||
      (item.scope === "complete" && (absPath === tempRoot || isInsidePath(tempRoot, absPath)))
    ) {
      skip(item.scope, normalized, "Pfad liegt außerhalb des zulässigen Bereichs");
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
    if (stat.isSymbolicLink()) {
      skip(item.scope, normalized, "Symlinks werden nicht gelöscht");
      continue;
    }
    if (nowMs - stat.mtimeMs < minAgeMs) {
      skip(item.scope, normalized, "Eintrag ist jünger als 10 Minuten");
      continue;
    }
    if (isProtectedOrphanPath(absPath, item.scope, completeRoot, tempRoot, refs)) {
      skip(item.scope, normalized, "Eintrag wird von einem Datenbank-Download referenziert");
      continue;
    }

    if (stat.isDirectory()) {
      // Only remove genuinely empty directories (depth >= 2 in complete, depth >= 1 in temp)
      // after resolving realpath containment to guard against symlinked ancestor directories.
      let realRoot: string;
      let realDir: string;
      try {
        [realRoot, realDir] = await Promise.all([fs.realpath(scopeRoot), fs.realpath(absPath)]);
      } catch {
        skip(item.scope, normalized);
        continue;
      }
      if (!isInsidePath(realRoot, realDir) || realDir === realRoot) {
        skip(item.scope, normalized, "Pfad ist kein sicherer Verzeichniseintrag");
        continue;
      }
      const children = await fs.readdir(absPath).catch(() => null);
      if (!children || children.length > 0) {
        skip(item.scope, normalized, "Verzeichnis ist nicht leer");
        continue;
      }
      try {
        await fs.rmdir(absPath);
        deleted++;
        await removeEmptyParentDirsAfterOrphanDelete(
          absPath,
          item.scope,
          scopeRoot,
          configuredCategories
        ).catch(() => {});
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTEMPTY") skip(item.scope, normalized);
        else throw error;
      }
      continue;
    }

    if (!stat.isFile()) {
      skip(item.scope, normalized, "Nur reguläre Dateien und leere Ordner werden gelöscht");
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

    try {
      await fs.unlink(absPath);
      deleted++;
      freedBytes += stat.size;
      await removeEmptyParentDirsAfterOrphanDelete(
        absPath,
        item.scope,
        scopeRoot,
        configuredCategories
      ).catch(() => {});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") skip(item.scope, normalized);
      else throw error;
    }
  }

  return { deleted, skipped, freedBytes, errors };
}
