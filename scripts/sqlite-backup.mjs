import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { resolveDatabaseConfig } from "./database-config.mjs";

function validateAbsoluteTargetPath(targetPath) {
  if (
    typeof targetPath !== "string" ||
    !targetPath.startsWith("/") ||
    /[\r\n\0]/.test(targetPath)
  ) {
    throw new Error("Absolute SQLite backup target path required");
  }
  const normalized = resolve(targetPath);
  const parentDir = dirname(normalized);
  let parentStat;
  try {
    parentStat = lstatSync(parentDir);
  } catch {
    throw new Error("SQLite backup target directory does not exist");
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error("SQLite backup target directory must be a real directory");
  }
  try {
    // Use lstatSync so even a dangling symlink at the target path is rejected fail-closed.
    lstatSync(normalized);
    throw new Error("SQLite backup target file already exists");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error instanceof Error ? error : new Error("SQLite backup target file already exists");
    }
  }
  return { normalized, parentDir };
}

/**
 * Create a WAL-safe, consistent online SQLite backup via parameterized `VACUUM INTO ?`
 * into a private sibling temp file, verify `PRAGMA quick_check` and `0600` permissions,
 * then publish atomically with `linkSync` (atomic EEXIST, never overwriting or unlinking
 * a pre-existing target file).
 */
export function createOnlineSqliteBackup(targetPath, options = {}) {
  let sourcePath = options.sourcePath ?? null;
  if (!sourcePath) {
    const config = resolveDatabaseConfig(options.env);
    if (config.provider !== "sqlite" || !config.sqlitePath) {
      throw new Error("Online SQLite backup requires an active SQLite database configuration");
    }
    sourcePath = config.sqlitePath;
  }

  let sourceStat;
  try {
    sourceStat = lstatSync(sourcePath);
  } catch {
    throw new Error("SQLite source database not found");
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    throw new Error("SQLite source database must be a regular file");
  }

  const { normalized: normalizedTarget, parentDir } = validateAbsoluteTargetPath(targetPath);
  const tempPath = join(parentDir, `.${basename(normalizedTarget)}.tmp-${randomUUID()}`);

  const oldUmask = process.umask(0o077);
  let db;
  try {
    db = new DatabaseSync(sourcePath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 30000");
    db.prepare("VACUUM INTO ?").run(tempPath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      /* Ignore cleanup error when VACUUM INTO failed before creating temp file. */
    }
    throw new Error("SQLite VACUUM INTO backup failed", { cause: error });
  } finally {
    try {
      db?.close();
    } finally {
      process.umask(oldUmask);
    }
  }

  try {
    chmodSync(tempPath, 0o600);
    const verifyDb = new DatabaseSync(tempPath, { readOnly: true });
    try {
      const rows = verifyDb.prepare("PRAGMA quick_check").all();
      if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
        throw new Error("SQLite backup quick_check failed");
      }
    } finally {
      verifyDb.close();
    }
    // Atomic publish: linkSync fails with EEXIST if another process created normalizedTarget
    // concurrently and never follows symlinks at the target path.
    try {
      linkSync(tempPath, normalizedTarget);
    } catch (linkError) {
      if (linkError?.code === "EEXIST") {
        throw new Error("SQLite backup target file already exists");
      }
      throw linkError;
    }
    unlinkSync(tempPath);
    return {
      ok: true,
      targetPath: normalizedTarget,
      sizeBytes: statSync(normalizedTarget).size,
      quickCheck: "ok",
    };
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      /* Best-effort removal of staging file only; never touch normalizedTarget. */
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) {
      throw new Error("Usage: node scripts/sqlite-backup.mjs <absolute-target-path>");
    }
    const result = createOnlineSqliteBackup(process.argv[2]);
    console.log(JSON.stringify(result));
  } catch (error) {
    const message = error instanceof Error ? error.message : "SQLite backup failed";
    console.error(`ERROR: ${message}`);
    process.exitCode = 1;
  }
}
