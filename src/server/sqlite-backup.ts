import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { databaseProvider } from "@/lib/db";
import { getDownloadBasePath } from "@/lib/download-paths";
import { getDownloadTempPath } from "@/lib/env";
import { PingufunkError } from "@/lib/errors";
import { describeError, logger } from "@/lib/logger";
import { normalizeSqliteFileUrl } from "../../scripts/create-prisma-client.mjs";
import { resolveDatabaseConfig } from "../../scripts/database-config.mjs";

class OnlineBackupUnsupportedError extends PingufunkError {
  constructor() {
    super(
      "Online-SQLite-Backups sind nur mit dem SQLite-Backend verfügbar. Für PostgreSQL bitte pg_dump verwenden (siehe docs/operations/database.md).",
      { code: "BACKUP_UNSUPPORTED_BACKEND", httpStatus: 400 }
    );
  }
}

export interface OnlineSqliteBackupHandle {
  readonly tempDir: string;
  readonly filePath: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly cleanup: () => Promise<void>;
}

function resolveSqliteDatabasePath(): string {
  let config: ReturnType<typeof resolveDatabaseConfig>;
  try {
    config = resolveDatabaseConfig();
  } catch {
    // Never propagate raw DATABASE_URL or secret-file details in thrown errors.
    throw new PingufunkError("Ungültige Datenbankkonfiguration.", {
      code: "INVALID_DATABASE_CONFIG",
      httpStatus: 500,
    });
  }
  if (config.provider !== "sqlite") {
    throw new OnlineBackupUnsupportedError();
  }
  const normalized = normalizeSqliteFileUrl(config.url);
  return normalized.startsWith("file:") ? normalized.slice(5) : normalized;
}

async function createPrivateBackupTempDir(preferredTempRoot?: string): Promise<string> {
  const candidates: string[] = [];
  if (preferredTempRoot) candidates.push(path.resolve(preferredTempRoot));
  candidates.push(os.tmpdir());
  try {
    const downloadBase = await getDownloadBasePath();
    candidates.push(path.resolve(getDownloadTempPath(downloadBase)));
  } catch {
    /* Ignore DB lookup failure if os.tmpdir() is already writable. */
  }

  let lastError: unknown;
  for (const root of new Set(candidates)) {
    try {
      await fs.mkdir(root, { recursive: true });
      const dir = await fs.mkdtemp(path.join(root, "pingufunk-sqlite-backup-"));
      await fs.chmod(dir, 0o700).catch(() => {});
      return dir;
    } catch (error) {
      lastError = error;
    }
  }
  throw new PingufunkError("Kein beschreibbares Temp-Verzeichnis für Online-Backup verfügbar.", {
    code: "BACKUP_TEMP_UNAVAILABLE",
    httpStatus: 500,
    cause: lastError,
  });
}

function formatBackupFileName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `pingufunk-backup-${stamp}.sqlite`;
}

/**
 * Create a transaction-consistent, WAL-canonicalized online backup of the main SQLite database
 * (`rundfunkarr.db`, deliberately excluding reconstructible `catalogue.sqlite`) inside a private
 * temporary directory compatible with `read_only: true` containers, verified via `PRAGMA quick_check`.
 *
 * Callers MUST either hand `handle` to `createBackupDownloadStream()` (which binds `cleanup()` to
 * the stream lifecycle) or invoke `await handle.cleanup()` on any error prior to returning a response.
 */
export async function createOnlineSqliteBackup(options?: {
  tempRoot?: string;
  now?: Date;
}): Promise<OnlineSqliteBackupHandle> {
  if (databaseProvider !== "sqlite") {
    throw new OnlineBackupUnsupportedError();
  }

  const sourcePath = resolveSqliteDatabasePath();
  const tempDir = await createPrivateBackupTempDir(options?.tempRoot);
  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    if (!cleanupPromise) {
      cleanupPromise = fs.rm(tempDir, { recursive: true, force: true }).catch((error) => {
        logger.warn(
          "SqliteBackup",
          "Failed to remove temporary backup directory",
          describeError(error)
        );
      });
    }
    return cleanupPromise;
  };

  const fileName = formatBackupFileName(options?.now ?? new Date());
  const filePath = path.join(tempDir, fileName);

  try {
    // 1. Online WAL-safe copy using read-only source connection (works even in maintenance mode).
    const sourceDb = new DatabaseSync(sourcePath, { readOnly: true, timeout: 5_000 });
    try {
      sourceDb.exec("PRAGMA query_only = ON");
      await backup(sourceDb, filePath);
    } finally {
      sourceDb.close();
    }

    // 2. Canonicalize only the private backup copy to single-file DELETE journal mode (no -wal/-shm).
    const copyDb = new DatabaseSync(filePath, { timeout: 5_000 });
    try {
      copyDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      copyDb.exec("PRAGMA journal_mode = DELETE");
      const checkRows = copyDb.prepare("PRAGMA quick_check").all() as Array<{
        quick_check?: unknown;
      }>;
      if (checkRows.length !== 1 || checkRows[0]?.quick_check !== "ok") {
        throw new Error("SQLite backup failed PRAGMA quick_check");
      }
    } finally {
      copyDb.close();
    }

    await fs.chmod(filePath, 0o600).catch(() => {});
    const stat = await fs.stat(filePath);

    return {
      tempDir,
      filePath,
      fileName,
      sizeBytes: stat.size,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/**
 * Wrap a temporary backup file in a backpressure-aware Web `ReadableStream<Uint8Array>` whose
 * cleanup is strictly bound to stream completion, close, error, or client cancellation — never
 * deleted early before bytes finish streaming.
 */
export function createBackupDownloadStream(
  handle: OnlineSqliteBackupHandle,
  options?: { highWaterMark?: number }
): ReadableStream<Uint8Array> {
  const nodeStream = createReadStream(handle.filePath, {
    highWaterMark: options?.highWaterMark ?? 64 * 1024,
  });

  let finished = false;
  const closeAndCleanup = async (): Promise<void> => {
    finished = true;
    if (!nodeStream.destroyed && !nodeStream.closed) {
      await new Promise<void>((resolve) => {
        nodeStream.once("close", () => resolve());
        nodeStream.destroy();
      });
    }
    await handle.cleanup();
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on("data", (chunk: string | Buffer) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        try {
          controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
          if ((controller.desiredSize ?? 0) <= 0) {
            nodeStream.pause();
          }
        } catch {
          void closeAndCleanup();
        }
      });
      nodeStream.pause();

      nodeStream.once("end", () => {
        finished = true;
        void handle.cleanup().finally(() => {
          try {
            controller.close();
          } catch {
            /* Stream may already be closed/cancelled. */
          }
        });
      });

      nodeStream.once("error", (err) => {
        finished = true;
        void handle.cleanup().finally(() => {
          try {
            controller.error(err);
          } catch {
            /* Stream may already be errored/cancelled. */
          }
        });
      });

      nodeStream.once("close", () => {
        if (!finished) {
          finished = true;
          void handle.cleanup();
        }
      });
    },
    pull() {
      if (!finished) {
        nodeStream.resume();
      }
    },
    async cancel() {
      await closeAndCleanup();
    },
  });
}
